.PHONY: help dev lint lint-py lint-ts format test build clean

help:
	@echo "make dev    - run nini-service (:4096) and web console (:5173) together"
	@echo "make lint   - ruff check + ruff format --check + eslint + prettier --check"
	@echo "make test   - pytest + workspace typecheck tests"
	@echo "make build  - build web/sdk bundles and Python wheels"
	@echo "make format - auto-format Python and TS/JSON/MD"
	@echo "make clean  - remove build artifacts, caches and virtualenvs"

dev:
	./scripts/dev.sh

lint: lint-py lint-ts

lint-py:
	uv run ruff check .
	uv run ruff format --check .

lint-ts:
	pnpm run lint

format:
	uv run ruff format .
	uv run ruff check --fix .
	pnpm run format

test:
	uv run pytest -q
	pnpm -r --if-present run test

build:
	pnpm -r --if-present run build
	uv build --all-packages --out-dir dist

clean:
	rm -rf dist .venv .pytest_cache .ruff_cache .expo
	rm -rf node_modules apps/web/dist apps/web/node_modules apps/mobile/node_modules
	rm -rf packages/nini-sdk-ts/dist packages/nini-sdk-ts/node_modules
	find . -name __pycache__ -type d -prune -exec rm -rf {} +
