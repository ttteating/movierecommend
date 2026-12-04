"""Regression checks without a running MySQL or Redis server."""
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from pydantic import ValidationError

from app.api import recommend


class FeedbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_event_validation_and_persistence(self):
        user = SimpleNamespace(userid=7)
        with (
            patch.object(recommend.RecommendationItem, "get_or_none", new_callable=AsyncMock) as get_item,
            patch.object(recommend.MovieInfo, "filter") as movies,
            patch.object(recommend.RecommendationEvent, "create", new_callable=AsyncMock) as create,
            patch.object(recommend, "cache_delete", new_callable=AsyncMock) as invalidate,
        ):
            get_item.return_value = SimpleNamespace(recommendationid=12)
            movies.return_value.exists = AsyncMock(return_value=True)
            payload = {"request_id": "batch", "movieid": None, "event_type": "not_interested"}
            with self.assertRaises(ValidationError):
                recommend.RecommendEvent(**payload)
            create.assert_not_awaited()
            payload["movieid"] = 42
            result = await recommend.record_event(recommend.RecommendEvent(**payload), user)
            self.assertEqual(result["code"], 200)
            get_item.assert_awaited_once_with(request_id="batch", movie_id=42, user_id=7)
            create.assert_awaited_once_with(recommendation_id=12, event_type="not_interested")
            invalidate.assert_awaited_once_with("recommendation:7:latest")
            get_item.return_value = None
            with self.assertRaises(HTTPException) as error:
                await recommend.record_event(recommend.RecommendEvent(**payload), user)
            self.assertEqual(error.exception.status_code, 404)
            self.assertEqual(create.await_count, 1)


class ResultTests(unittest.IsolatedAsyncioTestCase):
    async def test_stale_cache_filters_saved_feedback(self):
        cached = {"code": 200, "request_id": "batch", "items": [{"movieid": 42}, {"movieid": 43}]}
        with (
            patch.object(recommend, "cache_get", new_callable=AsyncMock, return_value=cached),
            patch.object(recommend.RecommendationEvent, "filter") as events,
            patch.object(recommend, "_fill_recommendation_slots", new_callable=AsyncMock, side_effect=lambda user, request, items, hidden: items),
        ):
            events.return_value.values_list = AsyncMock(return_value=[42])
            result = await recommend._recommendation_result(7)
            self.assertEqual(result["items"], [{"movieid": 43, "position": 1}])
            self.assertEqual(cached["items"], [{"movieid": 42}, {"movieid": 43}])
            self.assertEqual(events.call_args.kwargs["recommendation__user_id"], 7)

    async def test_database_result_filters_saved_feedback(self):
        with (
            patch.object(recommend, "cache_get", new_callable=AsyncMock, return_value=None),
            patch.object(recommend, "cache_set", new_callable=AsyncMock),
            patch.object(recommend.RecommendationItem, "filter") as records,
            patch.object(recommend.MovieInfo, "filter") as movies,
            patch.object(recommend.RecommendationEvent, "filter") as events,
            patch.object(recommend, "_fill_recommendation_slots", new_callable=AsyncMock, side_effect=lambda user, request, items, hidden: items),
        ):
            records.return_value.order_by.return_value.first = AsyncMock(
                return_value=SimpleNamespace(request_id="batch"),
            )
            records.return_value.order_by.return_value.values = AsyncMock(return_value=[{
                "movie_id": 42, "position": 1, "prediction_score": None, "algorithm_version": "legacy",
            }])
            movies.return_value.values = AsyncMock(return_value=[{
                "movieid": 42, "moviename": "Hidden movie", "picture": None,
            }])
            events.return_value.values_list = AsyncMock(return_value=[42])
            result = await recommend._recommendation_result(7)
            self.assertEqual(result["request_id"], "batch")
            self.assertEqual(result["items"], [])


if __name__ == "__main__":
    unittest.main()
