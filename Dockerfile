FROM python:3.11-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOST=0.0.0.0 \
    PORT=8765 \
    DB_PATH=/app/data/history.db

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY rtj_feed.py storage.py server.py ./
COPY static ./static

RUN mkdir -p /app/data

EXPOSE 8765

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python3 -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\", 8765)}/api/health', timeout=3)"

CMD ["python3", "server.py"]
