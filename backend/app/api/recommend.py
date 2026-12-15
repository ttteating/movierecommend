from typing import Literal
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4
import os

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from tortoise.expressions import Q
from tortoise.transactions import in_transaction

from app.auth import get_current_user
from app.celery_app import celery_app
from app.models import MovieCategory, MovieInfo, PersonalRating, RecommendationEvent, RecommendationItem, User
from app.rating_aggregation import enrich_rating_summaries
from app.redis_cache import cache_delete, cache_get, cache_set, cache_set_checked, get_redis

router = APIRouter()
TASK_OWNER_TTL = int(os.getenv("RECOMMENDATION_TASK_TTL", "86400"))
ALS_REGEN_ACTIVE_KEY = "recommendation:als-regeneration-active"
ALS_TRAIN_LOCK_KEY = os.getenv("ALS_TRAIN_LOCK_KEY", "recommendation:als-training-lock")
ALS_TRAIN_TIMEOUT = int(os.getenv("ALS_TRAIN_TIMEOUT_SECONDS", "14400"))
ALS_REGEN_RESERVATION_TTL = ALS_TRAIN_TIMEOUT + 1800


class RecommendEvent(BaseModel):
    request_id: str = Field(min_length=1, max_length=64)
    movieid: int = Field(gt=0)
    event_type: Literal["impression", "click", "not_interested"]


class AlsRegenerateRequest(BaseModel):
    exclude_request_id: str | None = Field(None, min_length=1, max_length=64)


@router.post("/generate", status_code=status.HTTP_202_ACCEPTED)
async def generate_recommendation(current_user: User = Depends(get_current_user)):
    request_id = uuid4().hex
    task_id = request_id
    owner_key = f"recommendation:task-owner:{task_id}"
    if not await cache_set_checked(owner_key, current_user.userid, ttl=TASK_OWNER_TTL):
        raise HTTPException(status_code=503, detail="推荐任务状态缓存不可用")
    await cache_delete(f"recommendation:{current_user.userid}:latest")
    try:
        celery_app.send_task(
            "recommendation.generate",
            args=[current_user.userid, request_id],
            task_id=task_id,
        )
    except Exception as exc:
        await cache_delete(owner_key)
        raise HTTPException(status_code=503, detail="推荐任务队列不可用，请启动 Redis 和 Celery Worker") from exc
    return {"code": 202, "request_id": request_id, "task_id": task_id, "msg": "推荐任务已提交"}


@router.post("/regenerate-als", status_code=status.HTTP_202_ACCEPTED)
async def regenerate_recommendation_with_als(
    data: AlsRegenerateRequest | None = None,
    current_user: User = Depends(get_current_user),
):
    exclude_request_id = data.exclude_request_id if data else None
    if exclude_request_id:
        try:
            UUID(exclude_request_id)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="exclude_request_id 格式无效") from exc
        if not await RecommendationItem.filter(
            request_id=exclude_request_id,
            user_id=current_user.userid,
        ).exists():
            raise HTTPException(status_code=404, detail="找不到当前用户的推荐批次")

    request_id = uuid4().hex
    task_id = request_id
    owner_key = f"recommendation:task-owner:{task_id}"
    if not await cache_set_checked(owner_key, current_user.userid, ttl=TASK_OWNER_TTL):
        raise HTTPException(status_code=503, detail="推荐任务状态缓存不可用")

    try:
        if await get_redis().exists(ALS_TRAIN_LOCK_KEY):
            await cache_delete(owner_key)
            raise HTTPException(status_code=409, detail="ALS 正在训练，请稍后再试")
        reserved = await get_redis().set(
            ALS_REGEN_ACTIVE_KEY,
            request_id,
            ex=ALS_REGEN_RESERVATION_TTL,
            nx=True,
        )
    except HTTPException:
        raise
    except Exception as exc:
        await cache_delete(owner_key)
        raise HTTPException(status_code=503, detail="ALS 任务状态服务暂不可用") from exc
    if not reserved:
        await cache_delete(owner_key)
        raise HTTPException(status_code=409, detail="已有 ALS 训练或换批任务正在运行")

    try:
        celery_app.send_task(
            "recommendation.regenerate_with_als",
            args=[current_user.userid, request_id, exclude_request_id],
            task_id=task_id,
        )
    except Exception as exc:
        try:
            await get_redis().eval(
                "if redis.call('get', KEYS[1]) == ARGV[1] then "
                "return redis.call('del', KEYS[1]) else return 0 end",
                1,
                ALS_REGEN_ACTIVE_KEY,
                request_id,
            )
        except Exception:
            pass  # Reservation expires automatically if Redis cleanup is unavailable.
        await cache_delete(owner_key)
        raise HTTPException(status_code=503, detail="ALS 任务队列不可用，请检查 Redis 和 Celery Worker") from exc
    return {
        "code": 202,
        "request_id": request_id,
        "task_id": task_id,
        "msg": "ALS 训练及推荐生成任务已提交",
    }


@router.get("/task/{task_id}")
async def get_recommendation_task_status(
    task_id: str,
    current_user: User = Depends(get_current_user),
):
    owner = await cache_get(f"recommendation:task-owner:{task_id}")
    if owner is None:
        raise HTTPException(status_code=404, detail="任务不存在或状态已过期")
    if int(owner) != current_user.userid:
        raise HTTPException(status_code=404, detail="任务不存在或状态已过期")
    result = celery_app.AsyncResult(task_id)
    payload = {"code": 200, "task_id": task_id, "state": result.state}
    if result.state == "SUCCESS":
        payload["result"] = result.result
    elif result.state == "PROGRESS" and isinstance(result.info, dict):
        payload["progress"] = result.info
    elif result.state == "FAILURE":
        payload["error"] = type(result.result).__name__
    return payload


async def _recommendation_result(user_id: int):
    cache_key = f"recommendation:{user_id}:latest"
    cached = await cache_get(cache_key)
    if cached is not None:
        return await _filter_negative_feedback(user_id, cached)
    latest = await RecommendationItem.filter(user_id=user_id).order_by("-generated_at", "-recommendationid").first()
    if latest is None:
        result = {"code": 200, "request_id": None, "items": []}
        await cache_set(cache_key, result, ttl=300)
        return result
    rows = await RecommendationItem.filter(
        request_id=latest.request_id, user_id=user_id,
    ).order_by("position").values(
        "movie_id", "position", "prediction_score", "algorithm_version",
        "recommendation_source",
    )
    movie_rows = await MovieInfo.filter(
        movieid__in=[row["movie_id"] for row in rows], deleted_at=None,
    ).values("movieid", "moviename", "picture")
    movie_map = {row["movieid"]: row for row in movie_rows}
    items = [
        {
            "movieid": row["movie_id"],
            "moviename": movie_map[row["movie_id"]]["moviename"],
            "picture": movie_map[row["movie_id"]]["picture"],
            "position": row["position"],
            "prediction_score": (
                row["prediction_score"]
                if str(row["algorithm_version"] or "").startswith("als-personalized-rerank-v1")
                else None
            ),
            "recommendation_source": (
                "popular_fallback"
                if "popular-fallback" in str(row["algorithm_version"] or "")
                else "als_rerank"
                if str(row["algorithm_version"] or "").startswith("als-personalized-rerank-v1")
                else "legacy"
            ),
        }
        for row in rows if row["movie_id"] in movie_map
    ]
    result = {"code": 200, "request_id": latest.request_id, "items": items}
    await cache_set(cache_key, result, ttl=300)
    return await _filter_negative_feedback(user_id, result)


async def _filter_negative_feedback(user_id: int, result: dict) -> dict:
    """Filter persisted feedback even when Redis contains an older result."""
    hidden_ids = set(await RecommendationEvent.filter(
        recommendation__user_id=user_id,
        event_type="not_interested",
        created_at__gte=datetime.now(timezone.utc) - timedelta(
            days=int(os.getenv("RECOMMENDATION_FEEDBACK_LOOKBACK_DAYS", "90")),
        ),
    ).values_list("recommendation__movie_id", flat=True))
    items = [
        item for item in result["items"] if item["movieid"] not in hidden_ids
    ]
    if result.get("request_id") and len(items) < 20:
        items = await _fill_recommendation_slots(user_id, result["request_id"], items, hidden_ids)
    return {**result, "items": [
        {**item, "position": position} for position, item in enumerate(items[:20], 1)
    ]}


async def _fill_recommendation_slots(user_id: int, request_id: str, items: list, hidden_ids: set) -> list:
    """Persist popular substitutes in this batch so their events remain valid."""
    async with in_transaction() as connection:
        await User.filter(userid=user_id).using_db(connection).select_for_update().first()
        # Read the batch again after locking: another request may have filled it.
        rows = await RecommendationItem.filter(
            user_id=user_id, request_id=request_id,
        ).using_db(connection).order_by("position", "recommendationid").values("movie_id", "position")
        batch_ids = {row["movie_id"] for row in rows}
        rated_ids = set(await PersonalRating.filter(user_id=user_id).using_db(connection).values_list("movie_id", flat=True))
        valid = await MovieInfo.filter(
            movieid__in=batch_ids, deleted_at=None,
        ).using_db(connection).values("movieid", "moviename", "picture")
        movie_map = {row["movieid"]: row for row in valid}
        item_map = {item["movieid"]: item for item in items}
        visible = [item_map.get(row["movie_id"], {
            **movie_map.get(row["movie_id"], {}),
            "prediction_score": None, "recommendation_source": "popular_fallback",
        }) for row in rows if row["movie_id"] in movie_map and row["movie_id"] not in hidden_ids
            and row["movie_id"] not in rated_ids][:20]
        candidates = await MovieInfo.filter(deleted_at=None).exclude(
            movieid__in=list(batch_ids | hidden_ids | rated_ids),
        ).using_db(connection).order_by("-web_numrating", "-averating", "movieid").limit(
            max(20 - len(visible), 0),
        ).values("movieid", "moviename", "picture") if len(visible) < 20 else []
        next_position = max((row["position"] for row in rows), default=0)
        for offset, movie in enumerate(candidates, 1):
            await RecommendationItem.create(
                user_id=user_id, request_id=request_id, movie_id=movie["movieid"],
                position=next_position + offset, algorithm_version="feedback-popular-fallback-v1",
                using_db=connection,
            )
            visible.append({**movie, "prediction_score": None, "recommendation_source": "popular_fallback"})
        return visible


@router.get("/result")
async def get_recommendation_result(current_user: User = Depends(get_current_user)):
    return await _recommendation_result(current_user.userid)


@router.get("/result/{userid}")
async def get_recommendation_result_for_user(userid: int, current_user: User = Depends(get_current_user)):
    if userid != current_user.userid:
        raise HTTPException(status_code=403, detail="不能查询其他用户的推荐结果")
    return await _recommendation_result(userid)


@router.get("/similar/{movieid}")
async def get_similar_movies(movieid: int, limit: int = Query(10, ge=1, le=50)):
    movie = await MovieInfo.get_or_none(movieid=movieid, deleted_at=None)
    if movie is None:
        raise HTTPException(status_code=404, detail="电影不存在或已删除")
    source_categories = set(await MovieCategory.filter(movie_id=movieid, deleted_at=None).values_list("category_id", flat=True))
    if source_categories:
        candidate_ids = await (
            MovieCategory.filter(category_id__in=source_categories, deleted_at=None)
            .exclude(movie_id=movieid)
            .order_by("movie_id")
            .distinct()
            .limit(5000)
            .values_list("movie_id", flat=True)
        )
        candidate_categories = await MovieCategory.filter(movie_id__in=candidate_ids, deleted_at=None).values(
            "movie_id", "category_id",
        )
        category_map: dict[int, set[int]] = {}
        for row in candidate_categories:
            category_map.setdefault(row["movie_id"], set()).add(row["category_id"])
        similarity_sets = {movie_id: values for movie_id, values in category_map.items()}
        source_set = source_categories
    else:
        source_set = {
            value.strip().casefold()
            for value in str(movie.typelist or "").split(",")
            if value.strip()
        }
        tokens = sorted(source_set)
        if not tokens:
            return {"code": 200, "data": []}
        type_query = Q(typelist__icontains=tokens[0])
        for token in tokens[1:]:
            type_query |= Q(typelist__icontains=token)
        fallback_ids = await (
            MovieInfo.filter(deleted_at=None)
            .exclude(movieid=movieid)
            .filter(type_query)
            .order_by("movieid")
            .limit(5000)
            .values_list("movieid", flat=True)
        )
        similarity_sets = {
            row["movieid"]: {
                value.strip().casefold()
                for value in str(row["typelist"] or "").split(",")
                if value.strip()
            }
            for row in await MovieInfo.filter(movieid__in=fallback_ids, deleted_at=None).values(
                "movieid", "typelist",
            )
        }

    candidate_ids = list(similarity_sets)
    candidates = await MovieInfo.filter(
        movieid__in=candidate_ids,
        deleted_at=None,
    ).values(
        "movieid", "moviename", "picture", "averating", "numrating",
        "web_numrating", "web_averating", "releasetime",
    )
    await enrich_rating_summaries(candidates)
    ranked = []
    for row in candidates:
        candidate_set = similarity_sets[row["movieid"]]
        union = source_set | candidate_set
        similarity = len(source_set & candidate_set) / len(union) if union else 0.0
        if similarity > 0:
            ranked.append({**row, "similarity_score": round(similarity, 6)})
    ranked.sort(
        key=lambda row: (
            -row["similarity_score"],
            -(row["averating"] or 0),
            -(row["web_numrating"] or 0),
            row["movieid"],
        )
    )
    return {
        "code": 200,
        "data": [
            {key: value for key, value in row.items() if key != "web_numrating"}
            for row in ranked[:limit]
        ],
    }


@router.post("/event")
async def record_event(data: RecommendEvent, current_user: User = Depends(get_current_user)):
    item = await RecommendationItem.get_or_none(
        request_id=data.request_id, movie_id=data.movieid, user_id=current_user.userid,
    )
    if item is None or not await MovieInfo.filter(movieid=data.movieid, deleted_at=None).exists():
        raise HTTPException(status_code=404, detail="找不到当前用户的有效推荐记录")
    await RecommendationEvent.create(recommendation_id=item.recommendationid, event_type=data.event_type)
    if data.event_type == "not_interested":
        await cache_delete(f"recommendation:{current_user.userid}:latest")
    return {"code": 200, "msg": "事件已记录"}
