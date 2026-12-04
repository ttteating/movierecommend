"""Rating summary and web-prior blending rules."""

from __future__ import annotations

from typing import Optional


# Web averages contribute a fixed prior; web vote counts are display totals,
# not the prior weight. All averages use the same five-point scale.
WEB_RATING_PRIOR_COUNT = 20


async def enrich_rating_summaries(items: list[dict]) -> list[dict]:
    """Read authoritative site counts; legacy numrating may contain either count."""
    from tortoise.functions import Avg, Count
    from app.models import PersonalRating

    if not items:
        return items
    aggregates = await PersonalRating.filter(
        movie_id__in=[item["movieid"] for item in items],
    ).group_by("movie_id").annotate(
        average=Avg("rating"), count=Count("rating"),
    ).values("movie_id", "average", "count")
    by_movie = {row["movie_id"]: row for row in aggregates}
    for item in items:
        aggregate = by_movie.get(item["movieid"])
        site_count = int(aggregate["count"]) if aggregate else 0
        site_average = float(aggregate["average"]) if aggregate else None
        web_count = max(int(item.get("web_numrating") or 0), 0)
        item.update(
            site_numrating=site_count,
            site_averating=site_average,
            numrating=web_count + site_count,
            averating=blend_movie_rating(item.get("web_averating"), site_average, site_count),
        )
    return items


def blend_movie_rating(
    web_average: Optional[float],
    site_average: Optional[float],
    site_count: int,
) -> Optional[float]:
    if site_count <= 0 or site_average is None:
        return web_average
    if web_average is None:
        return site_average

    prior_count = WEB_RATING_PRIOR_COUNT
    return (
        float(web_average) * prior_count + float(site_average) * site_count
    ) / (prior_count + site_count)
