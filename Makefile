.PHONY: help dev lint lint-py lint-ts format test audit check-primary-checkout e2e e2e-web build clean desktop-dev desktop-build desktop-build-universal

help:
	@echo "make dev    - run nini-service (:4096) and web console (:5173) together"
	@echo "make lint   - ruff check + ruff format --check + eslint + prettier --check"
	@echo "make audit  - check-primary-checkout + token-in-URL scanner selftest + gate (T1075, contract §5)"
	@echo "make check-primary-checkout - primary checkout is on main / not drifted (T868/T926)"
	@echo "make test   - pytest + workspace typecheck tests"
	@echo "make e2e    - three-end relay E2E (real service + real relay, 3 clients)"
	@echo "make e2e-web- web console E2E against the real service (direct + relay)"
	@echo "make build  - build web/sdk bundles and Python wheels"
	@echo "make desktop-dev   - run the Tauri desktop shell (loads the Vite dev server)"
	@echo "make desktop-build - build Nini.app (debug, macOS) at apps/desktop/src-tauri/target/debug/bundle/macos"
	@echo "make desktop-build-universal - build a release dmg that runs on Apple silicon and Intel Macs"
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

# T926: daily self-check entry.  NOT a git hook (.git/hooks is shared by every
# worktree and would block t761's merge path — T868).  Runs inside `make audit`
# so the existing self-check command is the trigger.
check-primary-checkout:
	sh scripts/check-primary-checkout.sh

# T1075 / contract §5: "zero bearer in production URLs" is proved by the scanner
# (0 hits in the 生产 group), not by `grep -rn "token="` — grep cannot see
# urlencode / URLSearchParams / template literals.
audit: check-primary-checkout
	uv run python scripts/scan_token_url.py --selftest
	uv run python scripts/scan_token_url.py --strict

e2e:
	uv run python scripts/e2e_three_ends.py

e2e-web:
	node apps/web/scripts/e2e-real-service.mjs

build:
	pnpm -r --if-present run build
	uv build --all-packages --out-dir dist

# macOS desktop shell (Tauri 2). Cargo lives in ~/.cargo/bin, which is often
# missing from non-login shells; prepend it for these targets only.
desktop-dev:
	PATH="$(HOME)/.cargo/bin:$$PATH" pnpm -C apps/desktop tauri dev

desktop-build:
	pnpm -C apps/web build
	PATH="$(HOME)/.cargo/bin:$$PATH" pnpm -C apps/desktop tauri build --debug

# One dmg for both architectures: needs `rustup target add x86_64-apple-darwin`,
# takes roughly twice as long as a native build.
desktop-build-universal:
	rustup target add x86_64-apple-darwin
	PATH="$(HOME)/.cargo/bin:$$PATH" pnpm -C apps/desktop tauri build --target universal-apple-darwin --bundles dmg

clean:
	rm -rf dist .venv .pytest_cache .ruff_cache .expo
	rm -rf node_modules apps/web/dist apps/web/node_modules apps/mobile/node_modules
	rm -rf packages/nini-sdk-ts/dist packages/nini-sdk-ts/node_modules
	find . -name __pycache__ -type d -prune -exec rm -rf {} +
