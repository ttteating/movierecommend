"""Publish precomputed ALS recommendations for one Celery request."""

import asyncio
import json
import logging
import math
import os
import subprocess
import sys
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from urllib.parse import unquote, urlsplit
from uuid import UUID

import asyncmy
from redis import Redis

from app.celery_app import celery_app
from app.database import DATABASE_URL, close_db, init_db
from app.models import MovieInfo, PersonalRating, RecommendationEvent, RecommendationItem, User
from app.redis_cache import cache_set_checked, close_redis, read_hot_cache_ids, refresh_hot_cache


LOG = logging.getLogger(__name__)
TOP_N = 20
CACHE_TTL = int(os.getenv("RECOMMENDATION_CACHE_TTL", "300"))
OFFLINE_RANK_WEIGHT = float(os.getenv("RECOMMENDATION_OFFLINE_RANK_WEIGHT", "0.75"))
POPULARITY_RANK_WEIGHT = float(os.getenv("RECOMMENDATION_POPULARITY_RANK_WEIGHT", "0.10"))
PROFILE_RANK_WEIGHT = float(os.getenv("RECOMMENDATION_PROFILE_RANK_WEIGHT", "0.15"))
CLICK_BOOST = float(os.getenv("RECOMMENDATION_CLICK_BOOST", "0.10"))
FEEDBACK_LOOKBACK_DAYS = int(os.getenv("RECOMMENDATION_FEEDBACK_LOOKBACK_DAYS", "90"))
EXPECTED_DATABASE = os.getenv("RECOMMENDATION_EXPECTED_DATABASE", "movierecommend_new")
ALS_TRAIN_LOCK_KEY = os.getenv("ALS_TRAIN_LOCK_KEY", "recommendation:als-training-lock")
ALS_REGEN_ACTIVE_KEY = "recommendation:als-regeneration-active"

RANK_WEIGHTS = (OFFLINE_RANK_WEIGHT, POPULARITY_RANK_WEIGHT, PROFILE_RANK_WEIGHT)
if not all(math.isfinite(weight) and weight >= 0 for weight in RANK_WEIGHTS):
    raise ValueError("Recommendation ranking weights must be non-negative")
if sum(RANK_WEIGHTS) <= 0:
    raise ValueError("At least one recommendation ranking weight must be positive")
RANKING_VERSION = (
    f"als-personalized-rerank-v1-o{OFFLINE_RANK_WEIGHT:g}"
    f"-p{POPULARITY_RANK_WEIGHT:g}-g{PROFILE_RANK_WEIGHT:g}-f{CLICK_BOOST:g}"
)


def _assert_recommendation_database() -> None:
    if os.getenv("RECOMMENDATION_WRITE_ENABLED") != "YES":
        raise RuntimeError("Set RECOMMENDATION_WRITE_ENABLED=YES to enable recommendation writes")
    if not DATABASE_URL:
        raise RuntimeError("DATABASE_URL must be configured")
    database = unquote(urlsplit(DATABASE_URL).path.lstrip("/"))
    if database != EXPECTED_DATABASE:
        raise RuntimeError("Recommendation source database does not match the configured database")
    write_url = os.getenv("RECOMMENDATION_WRITE_URL")
    if not write_url or unquote(urlsplit(write_url).path.lstrip("/")) != EXPECTED_DATABASE:
        raise RuntimeError("RECOMMENDATION_WRITE_URL must target the configured database")


def _load_recommendation_manifest() -> dict | None:
    root = Path(os.environ["ALS_RECOMMENDATION_ROOT"]).resolve()
    pointer_path = root / "latest.json"
    if not pointer_path.is_file():
        return None
    with pointer_path.open("r", encoding="utf-8") as stream:
        pointer = json.load(stream)
    if pointer.get("format") not in {"jsonl-v1", "jsonl-v2"} or not pointer.get("batch_id"):
        raise ValueError("Invalid ALS recommendation manifest")
    return pointer


def _load_als_for_user(user_id: int, pointer: dict | None) -> list[dict]:
    if pointer is None:
        return []
    root = Path(os.environ["ALS_RECOMMENDATION_ROOT"]).resolve()
    users_dir = Path(pointer["users_dir"]).resolve()
    if root not in users_dir.parents:
        raise ValueError("ALS recommendation manifest points outside the configured shared root")
    user_path = users_dir / f"{user_id}.jsonl"
    if not user_path.is_file():
        return []
    results = []
    with user_path.open("r", encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            if int(row["userid"]) != user_id:
                raise ValueError("ALS JSONL user id does not match requested user")
            results.append(row)
    return sorted(results, key=lambda row: (int(row["position"]), int(row["movieid"])))


def _load_published_hot_ids(pointer: dict | None) -> list[int] | None:
    if pointer is None:
        return None
    root = Path(os.environ["ALS_RECOMMENDATION_ROOT"]).resolve()
    hot_path_value = pointer.get("hot_pool_path")
    if not hot_path_value:
        return None
    hot_path = Path(hot_path_value).resolve()
    if root not in hot_path.parents:
        raise ValueError("ALS manifest hot pool points outside the configured shared root")
    with hot_path.open("r", encoding="utf-8") as stream:
        return [int(movie_id) for movie_id in json.load(stream)]


def feedback_adjusted_score(score: float, event_types: set[str]) -> float | None:
    """Apply recent explicit negative feedback and a bounded click boost."""
    if "not_interested" in event_types:
        return None
    return min(1.0, score + CLICK_BOOST) if "click" in event_types else score


class AlsTrainingInProgress(RuntimeError):
    """Raised when another worker already owns the global ALS training lock."""


@contextmanager
def _als_training_lock(*, blocking: bool):
    timeout = int(os.getenv("ALS_TRAIN_TIMEOUT_SECONDS", "14400")) + 600
    client = Redis.from_url(os.getenv("REDIS_URL", "redis://127.0.0.1:6379/0"))
    lock = client.lock(
        ALS_TRAIN_LOCK_KEY,
        timeout=timeout,
        blocking_timeout=timeout if blocking else 0,
    )
    acquired = False
    try:
        acquired = lock.acquire(blocking=blocking)
        if not acquired:
            raise AlsTrainingInProgress("An ALS training job is already running")
        yield
    finally:
        if acquired:
            try:
                lock.release()
            except Exception:
                LOG.exception("als_training_lock_release_failed")
        client.close()


def _run_als_training() -> dict:
    """Run the existing full ALS job and validate its newly published manifest."""
    project_root = Path(__file__).resolve().parents[2]
    job_path = project_root / "backend" / "jobs" / "als_recommender.py"
    publish_root = Path(os.environ["ALS_RECOMMENDATION_ROOT"]).resolve()
    run_id = uuid4().hex
    run_root = publish_root / "runs" / run_id
    snapshot_root = run_root / "snapshot"
    snapshot_root.mkdir(parents=True, exist_ok=False)
    timeout = int(os.getenv("ALS_TRAIN_TIMEOUT_SECONDS", "14400"))
    command = [
        sys.executable,
        str(job_path),
        "--snapshot-path", str(snapshot_root),
        "--model-path", str(run_root / "model"),
        "--metadata-path", str(run_root / "metadata.json"),
        "--split-mode", "rated_at",
        "--allow-random-bootstrap",
        "--batch-id", run_id,
        "--jsonl-recommendations-root", str(publish_root),
    ]
    subprocess.run(command, cwd=project_root, check=True, timeout=timeout)
    manifest_path = publish_root / "latest.json"
    with manifest_path.open("r", encoding="utf-8") as stream:
        manifest = json.load(stream)
    if manifest.get("format") != "jsonl-v2" or manifest.get("batch_id") != run_id:
        raise RuntimeError("ALS job did not publish a valid manifest for this run")
    metadata_path = Path(manifest["metadata_path"])
    hot_pool_path = Path(manifest["hot_pool_path"])
    if not metadata_path.is_file() or not hot_pool_path.is_file():
        raise RuntimeError("ALS manifest references an incomplete batch")
    LOG.info("als_candidates_published batch_id=%s run_id=%s", run_id, run_id)
    return {
        "batch_id": run_id,
        "users_dir": manifest["users_dir"],
        "snapshot_path": str(snapshot_root),
        "model_path": str(run_root / "model"),
        "metadata_path": str(metadata_path),
    }


def _release_als_regeneration_reservation(request_id: str) -> None:
    client = Redis.from_url(os.getenv("REDIS_URL", "redis://127.0.0.1:6379/0"))
    try:
        client.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then "
            "return redis.call('del', KEYS[1]) else return 0 end",
            1,
            ALS_REGEN_ACTIVE_KEY,
            request_id,
        )
    except Exception:
        LOG.exception("als_regeneration_reservation_release_failed request_id=%s", request_id)
    finally:
        client.close()


async def _build_response(user_id: int, request_id: str, rows: list[dict]) -> dict:
    movie_ids = [int(row["movie_id"]) for row in rows]
    movies = await MovieInfo.filter(movieid__in=movie_ids, deleted_at=None)
    movie_map = {movie.movieid: movie for movie in movies}
    items = []
    for position, row in enumerate(rows, start=1):
        movie = movie_map.get(int(row["movie_id"]))
        if movie is None:
            continue
        score = row.get("prediction_score")
        version = str(row.get("algorithm_version") or "")
        current_score = version.startswith("als-personalized-rerank-v1")
        items.append({
            "movieid": movie.movieid,
            "moviename": movie.moviename,
            "picture": movie.picture,
            "position": position,
            "prediction_score": float(score) if score is not None and current_score else None,
            "recommendation_source": (
                "als_rerank" if row.get("recommendation_source") == "als_hybrid"
                else row.get("recommendation_source")
                or ("popular_fallback" if "popular-fallback" in version else None)
                or ("als_rerank" if current_score else "legacy")
            ),
        })
    return {"code": 200, "request_id": request_id, "items": items}


async def _existing_request(user_id: int, request_id: str):
    rows = await RecommendationItem.filter(request_id=request_id).order_by("position").values(
        "user_id", "movie_id", "position", "prediction_score", "algorithm_version",
        "recommendation_source",
    )
    if not rows:
        return None
    if any(row["user_id"] != user_id for row in rows):
        raise RuntimeError("request_id already belongs to a different user")
    return rows


async def _insert_recommendation_rows(records: list[RecommendationItem]) -> None:
    parsed = urlsplit(os.environ["RECOMMENDATION_WRITE_URL"])
    connection = await asyncmy.connect(
        host=parsed.hostname,
        port=parsed.port or 3306,
        user=unquote(parsed.username or ""),
        password=unquote(parsed.password or ""),
        db=unquote(parsed.path.lstrip("/")),
        charset="utf8mb4",
        autocommit=False,
        connect_timeout=10,
        read_timeout=30,
    )
    insert_sql = """
        INSERT INTO recommendationitem
          (request_id, userid, movieid, position, movie_rating_snapshot,
           prediction_score, algorithm_version, recommendation_source, generated_at)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
    """
    try:
        async with connection.cursor() as cursor:
            await cursor.execute("SELECT DATABASE()")
            database_row = await cursor.fetchone()
            if not database_row or database_row[0] != EXPECTED_DATABASE:
                raise RuntimeError("Active recommendation writer is connected to an unexpected database")
            await cursor.executemany(insert_sql, [(
                row.request_id, row.user_id, row.movie_id, row.position,
                row.movie_rating_snapshot, row.prediction_score,
                row.algorithm_version, row.recommendation_source,
                row.generated_at.replace(tzinfo=None),
            ) for row in records])
        await connection.commit()
    except Exception:
        await connection.rollback()
        raise
    finally:
        connection.close()


async def _generate(
    user_id: int,
    request_id: str,
    exclude_request_id: str | None = None,
) -> dict:
    _assert_recommendation_database()
    await init_db()
    try:
        existing = await _existing_request(user_id, request_id)
        if existing is not None:
            response = await _build_response(user_id, request_id, existing)
            cache_written = await cache_set_checked(
                f"recommendation:{user_id}:latest", response, ttl=CACHE_TTL
            )
            return {"request_id": request_id, "count": len(response["items"]),
                    "items": response["items"],
                    "reused": True, "cache_written": cache_written}

        user = await User.get_or_none(userid=user_id, deleted_at=None)
        if user is None:
            raise ValueError("Cannot generate recommendations for a missing or deleted user")
        ratings = await PersonalRating.filter(user_id=user_id).select_related("movie").all()
        seen = {int(rating.movie_id) for rating in ratings}
        if exclude_request_id:
            previous_movie_ids = await RecommendationItem.filter(
                user_id=user_id,
                request_id=exclude_request_id,
            ).values_list("movie_id", flat=True)
            seen.update(int(movie_id) for movie_id in previous_movie_ids)
        genre_totals: dict[str, list[float]] = {}
        for rating in ratings:
            if rating.movie.deleted_at is not None:
                continue
            genres = str(rating.movie.typelist or "").split(",")
            normalized_rating = (float(rating.rating) - 1.0) / 4.0
            for genre in {value.strip().casefold() for value in genres if value.strip()}:
                total = genre_totals.setdefault(genre, [0.0, 0.0])
                total[0] += normalized_rating
                total[1] += 1.0
        genre_preferences = {
            genre: total / count for genre, (total, count) in genre_totals.items()
        }

        feedback_rows = await (
            RecommendationEvent.filter(
                recommendation__user_id=user_id,
                created_at__gte=datetime.now(timezone.utc) - timedelta(days=FEEDBACK_LOOKBACK_DAYS),
                event_type__in=["click", "not_interested"],
            )
            .values("recommendation__movie_id", "event_type")
        )
        feedback_by_movie: dict[int, set[str]] = {}
        for row in feedback_rows:
            feedback_by_movie.setdefault(int(row["recommendation__movie_id"]), set()).add(row["event_type"])

        manifest = _load_recommendation_manifest()
        als_rows = _load_als_for_user(user_id, manifest)
        als_ids = [int(row["movieid"]) for row in als_rows]
        if len(als_ids) != len(set(als_ids)):
            raise ValueError("ALS JSONL contains duplicate movie ids for one user")
        valid_als = await MovieInfo.filter(movieid__in=als_ids, deleted_at=None)
        movie_map = {movie.movieid: movie for movie in valid_als}
        als_ranked = []
        for row in als_rows:
            movie_id = int(row["movieid"])
            if movie_id in seen or movie_id not in movie_map:
                continue
            als_ranked.append({
                "movie": movie_map[movie_id],
                "offline_position": len(als_ranked) + 1,
                "recommendation_source": row.get("recommendation_source", "als_hybrid"),
                "algorithm_version": RANKING_VERSION,
            })

        hot_ids = _load_published_hot_ids(manifest)
        if hot_ids is None:
            hot_ids = await read_hot_cache_ids(limit=max(TOP_N * 5, 100))
        if hot_ids is not None:
            hot_rows = (await MovieInfo.filter(movieid__in=hot_ids, deleted_at=None)
                        if hot_ids else [])
            hot_map = {movie.movieid: movie for movie in hot_rows}
            hot_movies = [hot_map[movie_id] for movie_id in hot_ids if movie_id in hot_map]
        else:
            hot_movies = await MovieInfo.filter(deleted_at=None).order_by(
                "-averating", "-web_numrating", "movieid"
            ).limit(max(TOP_N * 5, 100))
            await refresh_hot_cache([
                (
                    movie.movieid,
                    float(movie.averating or 0) * 1_000_000
                    + float(movie.web_numrating or 0),
                )
                for movie in hot_movies
            ], ttl=max(CACHE_TTL, 3600))

        candidates_by_id = {item["movie"].movieid: item for item in als_ranked}
        hot_count = len(hot_movies)
        hot_denominator = max(hot_count - 1, 1)
        for hot_position, movie in enumerate(hot_movies, start=1):
            if movie.movieid in seen:
                continue
            item = candidates_by_id.get(movie.movieid)
            if item is None:
                item = {
                    "movie": movie,
                    "offline_position": None,
                    "recommendation_source": "popular_fallback",
                    "algorithm_version": RANKING_VERSION,
                }
                candidates_by_id[movie.movieid] = item
            item["popularity_score"] = 1.0 - (hot_position - 1) / hot_denominator

        als_count = max(len(als_ranked), 1)
        # Ordinal and profile signals share a bounded 0-1 scale; this is a
        # list-local ranking value, not an ALS rating prediction.
        for item in candidates_by_id.values():
            movie = item["movie"]
            genres = {value.strip().casefold() for value in str(movie.typelist or "").split(",") if value.strip()}
            item["offline_rank_score"] = (
                1.0 - (item["offline_position"] - 1) / als_count
                if item["offline_position"] is not None else 0.0
            )
            item["profile_score"] = (
                sum(genre_preferences[genre] for genre in genres if genre in genre_preferences)
                / len([genre for genre in genres if genre in genre_preferences])
                if any(genre in genre_preferences for genre in genres) else None
            )
            item["popularity_score"] = item.get("popularity_score")
            active_weights = []
            if item["offline_position"] is not None:
                active_weights.append((OFFLINE_RANK_WEIGHT, item["offline_rank_score"]))
            if item["popularity_score"] is not None:
                active_weights.append((POPULARITY_RANK_WEIGHT, item["popularity_score"]))
            if item["profile_score"] is not None:
                active_weights.append((PROFILE_RANK_WEIGHT, item["profile_score"]))
            if not any(weight > 0 for weight, _ in active_weights):
                fallback_signal = next((
                    (1.0, item[key]) for key in (
                        "popularity_score", "profile_score", "offline_rank_score",
                    )
                    if item.get(key) is not None
                ), (1.0, 0.0))
                active_weights = [fallback_signal]
            weight_total = sum(weight for weight, _ in active_weights)
            item["score"] = (
                sum(weight * value for weight, value in active_weights) / weight_total
                if weight_total else 0.0
            )
            item["score"] = feedback_adjusted_score(
                item["score"], feedback_by_movie.get(movie.movieid, set())
            )

        candidates = sorted(
            (item for item in candidates_by_id.values() if item["score"] is not None),
            key=lambda item: (-item["score"], item["movie"].movieid),
        )[:TOP_N]

        if len({item["movie"].movieid for item in candidates}) != len(candidates):
            raise ValueError("Candidate list contains duplicate movie ids")
        if any(item["movie"].deleted_at is not None for item in candidates):
            raise ValueError("Candidate list contains a soft-deleted movie")

        response_items = [{
            "movieid": item["movie"].movieid,
            "moviename": item["movie"].moviename,
            "picture": item["movie"].picture,
            "position": position,
            "prediction_score": round(float(item["score"]), 6),
            "recommendation_source": (
                "als_rerank" if item.get("recommendation_source") == "als_hybrid"
                else item.get("recommendation_source") or (
                "als_rerank" if item["offline_position"] is not None
                else "popular_fallback"
                )
            ),
        } for position, item in enumerate(candidates, start=1)]
        response = {"code": 200, "request_id": request_id, "items": response_items}

        if candidates:
            now = datetime.now(timezone.utc)
            records = [RecommendationItem(
                request_id=request_id,
                user_id=user_id,
                movie_id=item["movie"].movieid,
                position=position,
                movie_rating_snapshot=(
                    Decimal(str(item["movie"].averating))
                    if item["movie"].averating is not None else None
                ),
                prediction_score=Decimal(str(round(float(item["score"]), 6))),
                algorithm_version=item["algorithm_version"],
                recommendation_source=(
                    "als_rerank" if item.get("recommendation_source") == "als_hybrid"
                    else item.get("recommendation_source") or (
                    "als_rerank" if item["offline_position"] is not None
                    else "popular_fallback"
                    )
                ),
                generated_at=now,
            ) for position, item in enumerate(candidates, start=1)]

            # Source rows were read with the read-only ORM account. This separate
            # connection must have INSERT permission only on recommendationitem.
            await _insert_recommendation_rows(records)

        # Redis is updated only after MySQL commit. Cache failure never rolls back
        # durable results; the API can read MySQL and refill the cache.
        cache_written = await cache_set_checked(
            f"recommendation:{user_id}:latest", response, ttl=CACHE_TTL
        )
        hot_pool_available = bool(hot_movies)

        LOG.info(
            "recommendation_published request_id=%s user_id=%s items=%s algorithm=%s cache_written=%s hot_pool_available=%s",
            request_id, user_id, len(candidates), RANKING_VERSION, cache_written, hot_pool_available,
        )
        return {"request_id": request_id, "count": len(candidates), "items": response_items,
                "reused": False,
                "cache_written": cache_written, "hot_pool_available": hot_pool_available}
    finally:
        try:
            await close_db()
        finally:
            await close_redis()


@celery_app.task(
    name="recommendation.generate",
    bind=True,
    acks_late=True,
    reject_on_worker_lost=True,
    autoretry_for=(Exception,),
    retry_kwargs={"max_retries": 2},
    retry_backoff=True,
)
def generate_recommendation_task(self, user_id: int, request_id: str) -> dict:
    UUID(request_id)
    return asyncio.run(_generate(user_id, request_id))


@celery_app.task(
    name="recommendation.refresh_user",
    bind=True,
    acks_late=True,
    reject_on_worker_lost=True,
    autoretry_for=(Exception,),
    retry_kwargs={"max_retries": 2},
    retry_backoff=True,
)
def refresh_user_recommendations_task(self, user_id: int, request_id: str) -> dict:
    UUID(request_id)
    return asyncio.run(_generate(user_id, request_id))


@celery_app.task(
    name="recommendation.train_als",
    bind=True,
    acks_late=True,
    reject_on_worker_lost=True,
    autoretry_for=(subprocess.SubprocessError, OSError),
    retry_kwargs={"max_retries": 1},
    retry_backoff=True,
)
def train_als_candidates_task(self) -> dict:
    """Train from a replayable snapshot before publishing a completed batch."""
    try:
        with _als_training_lock(blocking=False):
            return _run_als_training()
    except AlsTrainingInProgress:
        LOG.info("scheduled_als_training_skipped reason=another_training_is_running")
        return {"skipped": True, "reason": "training_in_progress"}


@celery_app.task(
    name="recommendation.regenerate_with_als",
    bind=True,
    acks_late=True,
    reject_on_worker_lost=True,
)
def regenerate_recommendation_with_als_task(
    self,
    user_id: int,
    request_id: str,
    exclude_request_id: str | None = None,
) -> dict:
    """Train a new global ALS batch, then publish a fresh list for one user."""
    UUID(request_id)
    if exclude_request_id:
        UUID(exclude_request_id)
    try:
        self.update_state(state="PROGRESS", meta={"phase": "training"})
        with _als_training_lock(blocking=False):
            manifest = _run_als_training()
            self.update_state(state="PROGRESS", meta={"phase": "generating_recommendation"})
            result = asyncio.run(_generate(user_id, request_id, exclude_request_id))
            return {**result, "als_batch_id": manifest["batch_id"]}
    finally:
        _release_als_regeneration_reservation(request_id)
