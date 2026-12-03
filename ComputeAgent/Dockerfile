FROM python:3.11-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/src \
    PATH="/opt/venv/bin:$PATH" \
    PORT=5000

RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    && rm -rf /var/lib/apt/lists/* \
    && python -m venv /opt/venv \
    && useradd -m -u 10001 cfworker \
    && mkdir -p /workspace && chown -R cfworker:cfworker /workspace /app /opt/venv

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt && chown -R cfworker:cfworker /opt/venv

COPY src ./src
RUN chown -R cfworker:cfworker /app

USER cfworker
WORKDIR /workspace

EXPOSE 5000 8765

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/health', timeout=3)"

CMD ["python", "/app/src/supervisor.py"]
