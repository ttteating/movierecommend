import os
from datetime import timedelta
from pathlib import Path

try:
    from celery import Celery
except ImportError:
    Celery = None
from dotenv import load_dotenv
from app.spark_runtime import configure_spark_java

load_dotenv(Path(__file__).resolve().parents[2] / ".env")
configure_spark_java()

REDIS_URL = os.getenv("REDIS_URL", "redis://127.0.0.1:6379/0")
ALS_TRAIN_TIMEOUT_SECONDS = int(os.getenv("ALS_TRAIN_TIMEOUT_SECONDS", "14400"))
CELERY_VISIBILITY_TIMEOUT = int(os.getenv(
    "CELERY_VISIBILITY_TIMEOUT_SECONDS",
    str(max(43200, ALS_TRAIN_TIMEOUT_SECONDS * 2 + 1800)),
))
if Celery is None:
    class _UnavailableCelery:
        def send_task(self, *args, **kwargs):
            raise RuntimeError("celery package is not installed")
    celery_app = _UnavailableCelery()
else:
    celery_app = Celery(
        "movierecommend",
        broker=REDIS_URL,
        backend=os.getenv("CELERY_RESULT_BACKEND", REDIS_URL),
        include=["app.recommendation_tasks"],
    )
    celery_app.conf.update(
        task_serializer="json",
        result_serializer="json",
        accept_content=["json"],
        timezone="UTC",
        enable_utc=True,
        broker_connection_timeout=3,
        broker_connection_max_retries=1,
        broker_connection_retry_on_startup=True,
        broker_transport_options={
            "socket_connect_timeout": 2,
            "socket_timeout": 2,
            "visibility_timeout": CELERY_VISIBILITY_TIMEOUT,
        },
        result_backend_transport_options={"visibility_timeout": CELERY_VISIBILITY_TIMEOUT},
        task_publish_retry=True,
        task_publish_retry_policy={
            "max_retries": 1,
            "interval_start": 0,
            "interval_step": 0.2,
            "interval_max": 0.5,
        },
        beat_schedule={
            "publish-als-candidates": {
                "task": "recommendation.train_als",
                "schedule": timedelta(
                    seconds=max(60, int(os.getenv("ALS_TRAIN_INTERVAL_SECONDS", "604800")))
                ),
            },
        },
    )
