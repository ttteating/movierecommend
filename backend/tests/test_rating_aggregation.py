import unittest
from unittest.mock import AsyncMock, patch

from app.rating_aggregation import blend_movie_rating, enrich_rating_summaries


class RatingSummaryTests(unittest.IsolatedAsyncioTestCase):
    async def test_legacy_count_is_rebuilt_and_repeat_rating_does_not_add_person(self):
        for old_count in (23000, 1, 23001):
            with patch("app.models.PersonalRating.filter") as ratings:
                ratings.return_value.group_by.return_value.annotate.return_value.values = AsyncMock(
                    return_value=[{"movie_id": 42, "average": 5.0, "count": 1}],
                )
                items = [{"movieid": 42, "numrating": old_count,
                          "web_numrating": 23000, "web_averating": 4.0}]
                await enrich_rating_summaries(items)
                self.assertEqual(items[0]["numrating"], 23001)
                self.assertEqual(items[0]["site_numrating"], 1)
                self.assertAlmostEqual(items[0]["averating"], 85 / 21)

    async def test_no_site_ratings_preserves_web_baseline(self):
        with patch("app.models.PersonalRating.filter") as ratings:
            ratings.return_value.group_by.return_value.annotate.return_value.values = AsyncMock(return_value=[])
            items = [{"movieid": 42, "numrating": 0,
                      "web_numrating": 23000, "web_averating": 4.0}]
            await enrich_rating_summaries(items)
            self.assertEqual(items[0]["numrating"], 23000)
            self.assertEqual(items[0]["averating"], 4.0)
            self.assertIsNone(items[0]["site_averating"])

    async def test_site_only_and_unrated_movie(self):
        self.assertEqual(blend_movie_rating(None, 3.5, 2), 3.5)
        self.assertIsNone(blend_movie_rating(None, None, 0))
        self.assertAlmostEqual(blend_movie_rating(4.0, 3.0, 20), 3.5)
        with patch("app.models.PersonalRating.filter") as ratings:
            ratings.return_value.group_by.return_value.annotate.return_value.values = AsyncMock(
                return_value=[{"movie_id": 42, "average": 3.5, "count": 2}],
            )
            items = [{"movieid": 42, "web_numrating": None, "web_averating": None}]
            await enrich_rating_summaries(items)
            self.assertEqual(items[0]["numrating"], 2)
            self.assertEqual(items[0]["averating"], 3.5)
