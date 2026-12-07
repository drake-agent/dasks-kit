<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Dasks: 개인과 팀, 그리고 코딩 에이전트가 함께 쓰는 작업 보드" src="docs/assets/banner-light.svg" width="100%">
</picture>

[![CI](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-ready-d97757.svg)](FOR_AGENTS.md)
[![Codex](https://img.shields.io/badge/Codex-ready-111111.svg)](FOR_AGENTS.md)
[![macOS](https://img.shields.io/badge/macOS-only-lightgrey.svg)](#설치-개인용--고급-옵션)

[English](README.md) · **한국어**

> **주의력은 한정돼 있고, 가장 값진 자원이에요.**
> 일은 에이전트가 끌고 가고, 사람에게 올라오는 질문과 승인은 그럴 만한 이유가 있어야 해요.

Dasks는 **1인 개발자**부터 **고자율성 팀**까지, 코딩 에이전트(Claude Code, Codex 등)와 함께 일할 때 쓰는 macOS 작업 보드예요. 카드를 적으면 에이전트가 작업하고, 교차 모델 리뷰와 검증 증거(Evidence)를 붙여 draft PR로 올려요. **최종 머지 결정은 항상 사람이 해요.**

보드 데이터는 YAML·Markdown 파일로 된 평범한 git 저장소(팀 모드에서는 WAL SQLite 스토어)로 관리돼요. 기본값은 `127.0.0.1`에서만 열리고, [팀 모드 Tailnet](#팀-모드-5분-양도--운영-가이드)이나 [멀티 Mac 플릿](#캡틴과-플릿)을 명시적으로 켤 때만 네트워크로 연결돼요.

[빠른 시작](#빠른-시작) · [팀 모드 (5분 양도)](#팀-모드-5분-양도--운영-가이드) · [화면](#화면) · [문서](#문서) · [들어 있는 것](#들어-있는-것) · [쓰는 법](#쓰는-법) · [러너](#러너) · [캡틴과 플릿](#캡틴과-플릿) · [삭제](#삭제)

## 빠른 시작

내 상황에 맞는 경로를 고르세요.

| 상황 | 대상 | 소요 시간 | 방법 |
|---|---|---|---|
| **팀원 (팀 보드 합류)** | 이미 떠 있는 팀 보드에 내 에이전트 연결 | **30초** (설치 불필요) | 팀 URL 접속 → **Agent tokens** → **Copy prompt** → Claude Code / Codex에 붙여넣기 |
| **팀 관리자 (팀 보드 구축)** | 팀 공용 Tailnet 보드 띄우기 | **5분** | `./install.sh --team --owner <핸들> --tailscale-host <FQDN>` + `tailscale serve` |
| **개인용 (내 Mac 단독)** | 내 Mac에서 혼자 쓰는 로컬 보드 | **2분** | `./install.sh` → `open http://127.0.0.1:4747` |

> [!TIP]
> **한 Mac에서 개인 보드와 팀 보드를 같이 써도 되나요?**
> 네! `--team`은 `~/.dasks-team` 경로, 포트 `4748`, SQLite 스토어, LaunchAgent(`dev.dasks.team.server`), MCP(`dasks-team`)로 **물리적으로 완전히 격리**돼 설치돼요. 기존 개인 `~/.dasks` 데이터·토큰·원장은 절대 건드리지 않아요.

## 팀 모드 (5분 양도 · 운영 가이드)

Dasks 팀 모드는 **중앙 AI 공장을 강제하지 않아요.** 팀원 각자가 자기 에이전트(Claude Code, Codex 등)를 자유롭게 붙이고(`BYO-Agent`), 카드 주인(`owner`)은 항상 사람 1명으로 유지돼요. 새 프로젝트는 누구나 제안(`proposed`)하고 로컬에서 바로 프로토타입을 만든 뒤, **Owner 승인(`official`)**을 받으면 팀 Slack 싱크·공유 클라우드 위임 등 공유 자원이 열려요.

```mermaid
flowchart LR
  subgraph Team["팀원들 (각자 Mac / Tailnet)"]
    M1["Alex + Claude Code\n(claude via alex)"]
    M2["Mina + Codex\n(codex via mina)"]
    M3["Jun + Any Agent\n(agent via jun)"]
  end
  TS["tailscale serve\n(0600 Unix Socket SSO)"] --> Board["팀 보드 서버\n(SQLite + ~/.dasks-team)"]
  Team -->|브라우저 SSO + 원클릭 토큰| TS
  Board -->|프로젝트 승인 요청 & 알림| Slack["Slack (외부 의존성 0\nNotify / Socket Mode)"]
  Team -->|Draft PR + 검증 증거| GH[("GitHub")]
```

### 1단계 — 팀 관리자 (최초 1회, 5분)

필요 환경: **macOS**, **Node.js**(`22.23.4+`, `24.22.1+`, 또는 `26.12.1+`), **git**, **python3**, **Tailscale**(팀원 무설정 SSO용).

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh --team \
  --owner alex \
  --owner-login alex@acme.com \
  --tailscale-host dasks.tailnet.ts.net
```

1. **팀원 등록:** `~/.dasks-team/data/config.json`의 `team.members`에 팀원 핸들·Tailscale 로그인·표시 이름·(선택) Slack ID를 추가하고 보드를 재시작해요.
   ```bash
   launchctl kickstart -k gui/$(id -u)/dev.dasks.team.server
   ```
2. **Tailnet 연결:** 전용 `0600` Unix 도메인 소켓으로 노출해요(일반 루프백 TCP에서는 `Tailscale-User-Login` 헤더를 절대 신뢰하지 않아 스푸핑을 원천 차단해요).
   ```bash
   tailscale serve --bg unix:$HOME/.dasks-team/data/run/tailscale-proxy.sock
   ```
3. **팀원에게 URL 공유:** `https://dasks.tailnet.ts.net` 주소만 전달하면 끝!

### 2단계 — 팀원 합류 (30초, 별도 설치 없음)

팀원은 자기 Mac에 Dasks를 설치하거나 MCP를 설정하지 않아도 바로 에이전트를 연결할 수 있어요.

1. 브라우저에서 `https://dasks.tailnet.ts.net` 열기 (Tailscale 계정으로 자동 로그인).
2. 상단 **Agent tokens** 클릭 → 에이전트 이름(예: `claude`, `codex`) 입력 후 **Create** → **Copy prompt** 클릭.
3. 복사된 프롬프트를 Claude Code, Codex 등 에이전트 세션에 그대로 붙여넣기.
4. 에이전트가 `/api/wait`로 붙으면 토큰 패널에 **`Listening`** 배지가 초록색으로 켜져요. 언제든 **Disconnect**를 누르면 토큰이 즉시 폐기되고 열려 있던 모든 스트림이 끊어져요.

*(선택)* 팀 git 저장소에서 `dask` CLI나 MCP도 직접 쓰고 싶다면 저장소 루트에 `.dasks-board` 파일 한 줄(`profile=team`)만 두면, 개인 `~/.dasks` 대신 `~/.dasks-team/client.json`으로 자동 연결돼요.

### 팀 모드 핵심 기능

| 기능 | 설명 |
|---|---|
| **Tailscale SSO + 스푸핑 차단** | 전용 `0600` Unix 소켓 경계, `HttpOnly; SameSite=Strict` 세션 + CSRF 검증 |
| **BYO-Agent (`<agent> via <human>`)** | 팀원별 셀프 토큰 발급(`run/team-tokens.db`). 에이전트 토큰은 프로젝트 승인·타인 사칭 불가 |
| **원-페이스트 에이전트 연결** | `Copy prompt` 한 번으로 연결, 실시간 **`Listening`** 상태 표시, 원클릭 즉시 **`Disconnect`** |
| **프로젝트 승인 게이트** | 누구나 제안(`proposed`)하고 로컬 실험 가능 → Owner 1탭 승인(`official`, HMAC 서명 원장 `approvals.jsonl`) 시 팀 공유 자원 개방 |
| **충돌 레이더 & 검증 증거** | 두 에이전트가 같은 `touches:` 경로를 건드리면 배너로 즉시 경고; 카드 패널에 `ci_sha`·체크 결과·아티팩트 링크(Evidence) 표시 |
| **제로 의존성 Slack 연동** | 1단계 단방향 알림(`mode: "notify"`) 및 2단계 양방향 Socket Mode / Events API(`/dask sync accept` 채널 동의제) — 추가 npm 패키지 없음 |
| **클라우드 위임 어댑터 (선택)** | `official` 프로젝트에 한해 웹훅/커맨드 원격 러너 실행, 단일 카드 단기 토큰 + `lease_id` 펜싱 |

상세 운영·Slack·클라우드 위임 설정: **[docs/team.md](docs/team.md)**

## 설치 (개인용 / 고급 옵션)

macOS, 보안 수정이 들어간 Node(`22.23.4+`, `24.22.1+`, `26.12.1+`), git, python3가 필요해요. 브랜치 푸시에는 `gitleaks`(`brew install gitleaks`)가 필요해요.

**방법 1: 에이전트에게 맡기기.** Claude Code 또는 Codex에 아래 문장을 붙여 넣으세요.

```text
https://github.com/drake-agent/dasks-kit 의 FOR_AGENTS.md를 따라 Dasks를 설치하고, 첫 카드를 보여줘.
```

**방법 2: 직접 설치하기.**

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh
open http://127.0.0.1:4747
```

설치할 때 보드 로그인용 암호 문구(12자 이상)를 입력해요. 언제든 `./install.sh`를 다시 실행해 복구하거나 업그레이드할 수 있어요.

| 옵션 | 하는 일 |
|---|---|
| `--team` | **팀 모드** 보드를 `~/.dasks-team`에 격리 설치 (포트 `4748`, SQLite, LaunchAgent `dev.dasks.team.server`, MCP `dasks-team`) |
| `--owner HANDLE` | 초기 팀 Owner 핸들 (`--team`과 함께 사용, 기본 `$USER`) |
| `--owner-login EMAIL` | Owner Tailscale 로그인 이메일 (`--team`과 함께 사용) |
| `--tailscale-host FQDN` | Tailscale HTTPS 도메인, 예: `dasks.tailnet.ts.net` (`--team`과 함께 사용) |
| `--profile NAME` | 개인 보드와 분리된 `~/.dasks-<name>` 프로필로 설치 |
| `--port N` | 보드를 `N`번 포트에서 실행 (기본 `4747`, `--team`은 `4748`) |
| `--passphrase-file F` | 파일 `F`의 첫 줄을 로그인 암호 문구로 사용 |
| `--with-runner` | 자율 카드 러너 설치 및 활성화 ([docs/runner.md](docs/runner.md)) |
| `--with-merge-gate` | 서명된 승인 없이 `gh pr merge`를 막는 Claude Code 훅 설치 |
| `--with-secrets` | `dasks-secret` 빌드 및 설치 (macOS Keychain + Touch ID 시크릿 주입기) |
| `--listen ADDR` | 추가 사설 네트워크 주소 리슨 ([docs/fleet.md](docs/fleet.md)) |
| `--tls-cert F --tls-key F [--ca-file F]` | HTTPS 활성화 (루프백 외 `--listen` 시 필수) |
| `--join URL --token-file F [--ca-file F]` | 다른 Mac의 보드에 합류 (클라이언트·스킬·선택적 러너) |
| `--no-launchd` | LaunchAgent 없이 설치 (보드를 직접 실행) |
| `--no-claude-mcp` / `--no-codex-mcp` | 해당 도구의 MCP 등록 건너뛰기 |
| `--dry-run` | 파일을 수정하지 않고 변경 예정 사항만 출력 |

설치가 만든 모든 항목은 `install.json`에 기록되며, 설치기가 만들지 않은 파일·링크·스킬·MCP 설정은 절대 덮어쓰지 않아요.

## 화면

<img alt="홈: 내 차례, 진행 중인 카드, 프로젝트 진행률" src="docs/assets/home.png" width="100%">

<img alt="보드: 프로젝트별 카드를 상태대로" src="docs/assets/board.png" width="100%">

<img alt="오늘: 나에게 온 질문과 추천, 진행 중인 카드, 끝난 카드" src="docs/assets/today.png" width="100%">

## 문서

[Diátaxis](https://diataxis.fr/) 구조로 정리된 전체 **[문서 허브(docs/README.md)](docs/README.md)** 를 참고하세요.

| 분류 | 내용 | 문서 |
|---|---|---|
| **튜토리얼** | 설치부터 첫 카드 완료, 러너 실행까지 단계별 안내 | [Getting Started](docs/tutorials/getting-started.md) |
| **실무 가이드** | 팀 운영, 카드·스펙 작성, 플릿, 시크릿, 업그레이드 | [Team Mode](docs/team.md) · [Author Cards & Specs](docs/how-to/author-cards-and-specs.md) · [Run an Autonomous Fleet](docs/how-to/run-autonomous-fleet.md) · [Manage Secrets & Auth](docs/how-to/manage-secrets-and-auth.md) · [Upgrade & Backup](docs/upgrade.md) · [CI Runners](docs/ci-runners.md) |
| **레퍼런스** | CLI, 39개 MCP 도구, HTTP API, 저장소, 설정 스키마 | [Reference Index](docs/reference/index.md) · [HTTP API](docs/api.md) · [Cards](docs/cards.md) · [Specs](docs/specs.md) · [Runner](docs/runner.md) · [Captain](docs/captain.md) · [Fleet](docs/fleet.md) · [Auth](docs/auth.md) · [Secrets](docs/secrets.md) · [Versions](docs/versions.md) · [Storage](docs/storage.md) |
| **아키텍처 설명** | 시스템 경계, 교차 모델 안전장치, 스토리지 트레이드오프 | [Architecture & Mental Model](docs/explanation/architecture.md) |

> [!TIP]
> **AI 에이전트용 진입점:** [`llms.txt`](llms.txt) (요약 인덱스), [`llms-full.txt`](llms-full.txt) (단일 파일 번들), [`FOR_AGENTS.md`](FOR_AGENTS.md) (설치·검증 프로토콜), 기본 스킬([`dasks`](skills/dasks/SKILL.md), [`spec-writer`](skills/spec-writer/SKILL.md), [`review-loop`](skills/review-loop/SKILL.md), [`captain`](skills/captain/SKILL.md)).

## 들어 있는 것

| 구성 | 설명 |
|---|---|
| **보드 서버 & 웹 UI** | 홈, 오늘(내 차례), 보드, 목표, 프로젝트별 페이지, 리뷰 정리([docs/api.md](docs/api.md#review-triage)), 하루 요약, 한국어/영어 전환 |
| **팀 모드 & 원-페이스트 연결** | Tailnet SSO, BYO-Agent `<agent> via <human>` 토큰, `Copy prompt` + 실시간 `Listening`/`Disconnect`, Owner 프로젝트 승인, 충돌 레이더, Evidence 뷰어, Slack 싱크, 클라우드 위임([docs/team.md](docs/team.md)) |
| **`dasks` MCP 서버** | Claude Code와 Codex용 39개 도구: 카드·스펙·메시지·체크 항목·아이디어·교훈·프로젝트 프로필·하루 요약 |
| **`dask` CLI** | 저장소 안에서 쓰는 카드 흐름: `ready`, `begin`, `spec`, `submit`, `verify`, `review-record`, `release`, `msg`, `alarm`, `runner status` |
| **`dasks` CLI (별칭 `gb`)** | 어느 셸에서나 보드를 직접 읽고 쓰기, 프로젝트 프로필, 플릿 상태, 백업, 핸즈오프 모드 |
| **에이전트 스킬** | `dasks`, `spec-writer`, `review-loop`, `captain` (Claude Code & Codex 모두 자동 설치) |
| **카드 러너** | 선택: 부재 중 준비된 카드를 빌드·교차 리뷰하고 draft PR 생성. 반복 실패 서킷 브레이커, 겹침 게이트, SQLite 리스, 라이브 창 포함([docs/runner.md](docs/runner.md)) |
| **CI 러너 (`dasks-ci`)** | 선택: 내 Mac에 GitHub Actions 자체 호스팅 러너를 슬롯 상한에 맞춰 관리([docs/ci-runners.md](docs/ci-runners.md)) |
| **시크릿 & 머지 게이트** | 선택: `dasks-secret`(Keychain + Touch ID 시크릿 주입기) 및 Claude Code 머지 게이트 훅 |

## 쓰는 법

MCP가 등록되었거나 팀 모드 `Copy prompt`를 붙여넣은 뒤, Claude Code나 Codex에 바로 말하면 돼요.

| 이렇게 말하면 | 이렇게 돼요 |
|---|---|
| `"Dasks 카드 목록 보여줘"` | `list_tasks`를 호출해 프로젝트·상태별로 정리해요 |
| `"web에 카드 만들어줘: 메일 보내는 문의 폼"` | 제목, 마일스톤, 완료 기준을 갖춘 새 카드를 만들어요 |
| `"demo.t-hello 작업해줘"` | 카드를 claim하고 `human/demo.t-hello` 브랜치에서 구현 후 draft PR을 열어 리뷰로 옮겨요 |
| `"내가 결정할 거 뭐 있어?"` | 리뷰 중이거나 내 결정을 기다리는 카드를 What·Why·Do·Recommend·After로 요약해요 |
| `"web.t-form PR을 Codex가 리뷰하게 해줘"` | 최대 2패스 교차 모델 리뷰를 돌려 재현 가능·고위험 지적만 블로킹해요 |
| `"다음 web 카드에 남길 교훈 적어줘"` | 프로젝트 페이지에서 확정할 수 있는 교훈 제안을 남겨요 |

셸에서 직접 쓸 수도 있어요.

```bash
dasks new web "Add a contact form" --body $'## Done criteria\n- the form sends a test mail'
dask ready
dask begin web.t-form --tool claude
dask submit web.t-form --summary "Contact form with mail sending"
```

### 에이전트가 지키는 안전장치

| 규칙 | 이유 |
|---|---|
| `review` / `blocked-on-user` 이동 시 `## Context` 필수 | 다른 탭을 열지 않고 What·Why·Do·Recommend·After를 한눈에 보고 결정 |
| 승인은 로그인한 사람만 가능 | 카드 메시지나 다른 에이전트의 말은 절대 승인으로 취급하지 않음 |
| 푸시 전 `gitleaks` 검사 필수 | 비밀 값이 git 원격 저장소에 올라가는 것을 차단 |
| Draft PR만 생성 | 머지 권한은 사람에게 유지 (머지 게이트 훅으로 강제 가능) |
| 스코프 제한 Bearer 토큰 (`0600`) | 비인가 스크립트·웹페이지 접근과 권한 상승 차단([docs/auth.md](docs/auth.md)) |

## 러너

`dasks-runner`는 내가 자리를 비운 동안 준비된 카드를 처리해요. `touches:` 배타 락과 SQLite 리스로 카드를 점유한 뒤 격리된 `dasks/<card>` 워크트리에서 `claude -p` 또는 `codex exec`로 구현하고, 교차 모델 리뷰(최대 2패스)와 `gitleaks` 검사를 거쳐 **draft PR**을 열고 `review`로 넘겨요.

- **스펙 우선:** 바로 구현할 카드가 없으면 남는 슬롯이 원격 기본 브랜치를 읽기 전용으로 보고 스펙을 작성·적대적 리뷰해요([docs/specs.md](docs/specs.md)).
- **라이브 창:** 최근 단계, 수정 파일, 레닥션된 diff를 15초마다 카드 패널에 스트리밍해요.

<p align="center">
  <img alt="카드 패널 라이브 창: 에이전트 진행 단계, 수정 파일, 레닥션된 diff" src="docs/assets/live-window.jpg" width="480">
</p>

```bash
./install.sh --with-runner
dask runner status
```

러너를 켜기 전에 [docs/runner.md](docs/runner.md)를 꼭 읽어 주세요.

## 캡틴과 플릿

여러 대의 Mac을 HTTPS 중앙 보드 하나로 묶고, 단일 리스 **캡틴** 세션으로 플릿을 조율할 수 있어요.

- **플릿 ([docs/fleet.md](docs/fleet.md)):** 보드 Mac에서 `./install.sh --listen <addr> --tls-cert <pem> --tls-key <key>` 실행 → `dasks machine add <name>`으로 머신 토큰 발급 → 합류 Mac에서 `./install.sh --join <url> --token-file <f>` 실행.
- **캡틴 ([docs/captain.md](docs/captain.md)):** `dasks-captain`으로 보드 리스를 잡고 `dasks-captain-watch` 이벤트를 감시해요. `dask captain-merge`는 CI 통과 + 해당 head SHA의 교차 모델 리뷰 clean + `risk-paths.txt` 미변경 시에만 머지해요.

## 테스트 & 패키징

타입체크, 골든패스 형식 상태머신 가드, 전체 테스트 실행:

```bash
npm ci && npm run verify
```

git 추적 파일만으로 배포 타르볼 패키징:

```bash
./scripts/package.sh
# -> dist/dasks-kit-<version>.tar.gz
```

## 삭제

```bash
./uninstall.sh                 # 개인 보드 및 러너 중지, 설치 파일 제거 (데이터 유지)
./uninstall.sh --team          # 격리된 팀 보드(~/.dasks-team)만 깔끔하게 제거
./uninstall.sh --team --purge  # ~/.dasks-team 데이터·토큰·로그까지 완전 삭제
```

## 라이선스

[MIT](LICENSE). `public/ds/fonts`의 번들 폰트는 SIL Open Font License를 따릅니다.
