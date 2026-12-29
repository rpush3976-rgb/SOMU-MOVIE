# SOMU MOVIE BOX — Python edition (web app + Telegram bot, zero pip dependencies)
# Works on any container host / VPS (choose an India or Singapore region!).
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PORT=8090 \
    HOST=0.0.0.0

WORKDIR /app
COPY . .

EXPOSE 8090
CMD ["python", "py/app.py"]
