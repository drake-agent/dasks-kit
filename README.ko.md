<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Dasks — 사람과 AI 코딩 에이전트가 함께 쓰는 작업 보드" src="docs/assets/banner-light.svg" width="100%">
</picture>

[![CI](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/drake-agent/dasks-kit)](https://github.com/drake-agent/dasks-kit/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-ready-lightgrey.svg)](#시작하기)

[English](README.md) · **한국어**

# Dasks: 사람과 AI 코딩 에이전트가 같이 쓰는 작업 보드

Dasks는 macOS용 작업 보드예요. 할 일을 카드로 적으면 Claude Code나 Codex 같은 AI 코딩 에이전트가 카드를 가져가 브랜치에서 코드를 만들어요. 그다음 다른 AI 모델이 코드를 리뷰하고, 시크릿 유출을 검사하고, 테스트 결과를 붙인 Draft PR을 열어요. 사용자는 짧은 요약을 읽고 머지할지 정해요.

혼자서도, 팀으로도 쓸 수 있어요. 사람마다 자기 에이전트를 연결해요.

<img alt="오늘 화면: 내가 결정할 항목, 진행 중인 작업, 완료된 카드" src="docs/assets/today.png" width="100%">

[할 수 있는 일](#할-수-있는-일) · [사용 흐름](#사용-흐름) · [시작하기](#시작하기) · [팀 모드](#팀-모드) · [안전 규칙](#안전-규칙) · [문서](#문서)

---

## 할 수 있는 일

- **카드에 맥락이 남아요.** 목표, 요구사항, 메모, 진행 기록이 카드 한 장에 있어서 다른 에이전트가 이어받아도 같은 설명을 반복하지 않아도 돼요.
- **에이전트는 Draft PR만 열어요.** 기본 설정에서는 에이전트가 스스로 머지하지 않아요. 예외 하나는 [안전 규칙](#안전-규칙)에 있어요.
- **여러 에이전트를 쓸 수 있어요.** Claude Code, Codex, 터미널에서 도는 다른 에이전트 모두 되고, 팀원마다 다른 도구를 써도 돼요.
- **데이터는 내 Mac에 있어요.** 카드는 일반 파일로 저장돼요. 클라우드 계정이 필요 없고, 보드는 인터넷에 공개되지 않아요.

---

## 사용 흐름

카드 하나는 세 단계로 진행돼요.

### 1. 카드를 적어요
만들고 싶은 기능을 짧은 카드로 적어요. (예: *"웹사이트에 문의 폼 추가하기"*)

### 2. 에이전트에게 맡겨요
Claude Code나 Codex에 평소 말투로 요청해요. 예를 들면 이래요.
- *"Dasks 카드 목록 보여줘"*
- *"`web.t-contact-form` 작업해줘"*
- *"`web.t-contact-form` PR을 Codex가 리뷰하게 해줘"*
- *"지금 내가 결정할 거 뭐 있어?"*

백그라운드 러너를 켜 두면 자리를 비운 사이에도 준비된 카드를 만들어 줘요.

### 3. 오늘(Today) 탭에서 확인해요
**오늘** 탭에는 끝난 PR과 답을 기다리는 질문이 모여 있어요. 항목마다 **무엇을 바꿨는지**, **왜 바꿨는지**, **무엇을 확인할지**, **추천안**이 요약돼 있어요.

<img alt="홈 화면: 내가 확인할 항목, 진행 중인 카드, 프로젝트 진행률" src="docs/assets/home.png" width="100%">

<img alt="보드 화면: 프로젝트별 카드를 상태별로 한눈에 보기" src="docs/assets/board.png" width="100%">

---

## 시작하기

상황에 맞는 방법 하나를 골라요.

### A. 팀 보드에 합류하기

설치할 것은 없어요.

1. 팀원이 공유한 팀 보드 주소(예: `https://dasks.your-tailnet.ts.net`)를 브라우저로 열어요.
2. **Agent tokens** → **Create** → **Copy prompt**를 차례로 눌러요.
3. 복사된 내용을 **Claude Code**나 **Codex**에 붙여넣어요.

에이전트가 연결되면 토큰 옆에 **Listening** 배지가 나타나요. 배지는 몇 초 늦게 뜰 수 있어요. **Disconnect**를 누르면 그 에이전트의 접근이 끊겨요.

---

### B. 혼자 쓰기

> macOS, `Node.js`(22는 22.23.4 이상, 24는 24.22.1 이상, 26은 26.12.1 이상), `git`, `python3`, `gitleaks`(`brew install gitleaks`)가 필요해요. `dask submit`은 푸시 전에 gitleaks를 쓰고, 설치 과정에서는 쓰지 않아요.

**에이전트에게 설치를 맡기기.** Claude Code나 Codex에 아래 문장을 붙여넣어요.

```text
https://github.com/drake-agent/dasks-kit 의 FOR_AGENTS.md를 따라 Dasks를 설치하고, 첫 카드를 보여줘.
```

**터미널에서 직접 설치하기.**

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh
open http://127.0.0.1:4747
```

설치 중에 로그인 암호 문구(12자 이상)를 물어요. 설치가 끝나면 샘플 카드(`demo.t-hello`)가 생기고 Claude Code와 Codex에 Dasks가 등록돼요.

---

### C. 팀 보드 운영하기

팀 보드를 돌릴 Mac에서 아래를 실행해요.

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh --team \
  --owner alex \
  --owner-login alex@acme.com \
  --tailscale-host dasks.your-tailnet.ts.net
```

그다음에 해야 할 일이에요.
1. `~/.dasks-team/data/config.json`의 `team.members`에 팀원을 추가하고 서버를 다시 시작해요.
2. 설치 마지막에 출력되는 `tailscale serve` 명령을 실행하고, 팀원에게 `https://dasks.your-tailnet.ts.net` 주소를 보내요.

> [!NOTE]
> **이 Mac에서 개인 보드를 쓰고 있나요?** `--team`은 별도 폴더(`~/.dasks-team`, 포트 `4748`)에 설치해요. 개인 보드의 데이터와 토큰은 바뀌지 않아요.

---

## 팀 모드

팀 모드는 사람마다 자기 AI 에이전트를 쓰는 팀을 위한 기능이에요.

- **모든 카드에는 사람 담당자가 있어요.** 에이전트는 팀원 대신 일하고, 화면과 Slack에 `claude via mina`, `codex via alex`처럼 표시돼요.
- **팀원은 설치할 것이 없어요.** Tailscale로 로그인하고 **Copy prompt**를 눌러 에이전트에 붙여넣으면 돼요.
- **팀 프로젝트가 되려면 Owner 승인이 필요해요.** 누구나 프로젝트를 제안하고 자기 에이전트로 로컬에서 먼저 만들어 볼 수 있어요. 프로젝트 Owner가 **Approve**를 누르면 팀 프로젝트가 되고, 팀 Slack 알림과 선택형 클라우드 러너를 쓸 수 있어요.
- **같은 파일을 동시에 고치면 경고가 떠요.** 두 에이전트가 같은 파일을 동시에 수정하면 보드에 경고 배너가 나타나요.
- **카드에서 테스트 결과를 봐요.** 테스트 결과, 커밋 SHA, 체크 요약이 카드 패널에 있어서 GitHub를 열기 전에 확인할 수 있어요.
- **Slack은 선택이에요.** 프로젝트 승인 요청이나 PR 준비 알림을 Slack으로 받을 수 있어요. 프로젝트 채널 동기화는 채널이 `/dask sync accept`로 동의한 뒤에만 켜져요.

설정 전체는 [팀 모드 가이드](docs/team.md)에 있어요.

---

## 안전 규칙

| 규칙 | 내용 |
|---|---|
| 에이전트는 Draft PR만 열고 머지하지 않아요 | 승인은 보드 UI에 로그인한 사람만 할 수 있어요. 채팅 메시지는 승인으로 치지 않아요. |
| 예외는 Captain 모드예요 | 선택 기능인 Captain은 CI가 통과하고 교차 모델 리뷰가 깨끗하고 risk-path 검사를 통과한 PR만 머지해요. 기본 설정에서는 그 커밋에 대한 보드의 머지 승인도 필요해요. `captain.auto_merge`나 hands-off 모드를 켜면(둘 다 기본값은 꺼짐) 이 승인을 기다리지 않아요. [docs/captain.md](docs/captain.md)를 보세요. |
| 푸시 전 시크릿 검사 | `dask submit`이 푸시 전에 변경 내용에 `gitleaks`를 돌려서 API 키가 GitHub로 나가지 않게 해요. |
| 넘기기 전에 맥락 작성 | 에이전트는 무엇·왜·할 일·추천·이후를 채워야 카드를 리뷰로 넘기거나 질문할 수 있어요. |
| 에이전트 접근 해제 | 에이전트마다 권한이 제한된 토큰을 쓰고, 토큰을 해제하면 연결이 끊겨요. |

---

## 선택 기능

처음에는 보드와 내 에이전트만 있으면 돼요. 필요할 때 아래 기능을 켜세요.

- **자동 카드 러너 ([docs/runner.md](docs/runner.md)).** 자리를 비운 사이 준비된 카드를 만들고, 교차 모델 리뷰를 돌리고, Draft PR을 열어요. 카드 안의 라이브 창에서 최근 작업 단계와 변경 내용을 볼 수 있어요.

  <p align="center">
    <img alt="카드 안의 라이브 진행 창: 에이전트 작업 단계와 변경 내용" src="docs/assets/live-window.jpg" width="480">
  </p>

- **Touch ID 시크릿 주입 ([docs/secrets.md](docs/secrets.md)).** API 키를 macOS Keychain에 두고, 에이전트를 실행할 때마다 Touch ID로 승인해요. 키가 채팅이나 코드에 남지 않아요.
- **멀티 Mac 플릿과 캡틴 ([docs/fleet.md](docs/fleet.md), [docs/captain.md](docs/captain.md)).** 여러 Mac을 워커 러너로 연결하고, 캡틴 세션 하나가 이를 조율해요.
- **자체 호스팅 CI 러너 ([docs/ci-runners.md](docs/ci-runners.md)).** 내 Mac에서 GitHub Actions 러너를 동시 실행 수 상한에 맞춰 관리해요.

---

## 문서

<details>
<summary><strong>설치와 삭제 옵션</strong></summary>

| 옵션 | 설명 |
|---|---|
| `./install.sh` | 개인용 보드 설치 (`~/.dasks`, 포트 `4747`), CLI·스킬·MCP 등록 |
| `--team` | 격리된 팀 모드 보드 설치 (`~/.dasks-team`, 포트 `4748`, SQLite, `dasks-team` MCP) |
| `--owner HANDLE` / `--owner-login EMAIL` | 초기 팀 Owner 핸들과 Tailscale 로그인 이메일 (`--team` 전용) |
| `--tailscale-host FQDN` | 팀 로그인용 Tailscale HTTPS 도메인 (`--team` 전용) |
| `--profile NAME` | 별도 프로필 폴더(`~/.dasks-<name>`)로 격리 설치 |
| `--port N` | 보드 포트 지정 |
| `--passphrase-file F` | 파일 `F`에서 로그인 암호 문구 읽기 |
| `--with-runner` | 자동 백그라운드 카드 러너 함께 설치 |
| `--with-merge-gate` | 사람 승인 없이 `gh pr merge`를 막는 Claude Code 훅 추가 |
| `--with-secrets` | `dasks-secret` 빌드 및 설치 (Keychain + Touch ID 시크릿 주입기) |
| `--listen ADDR --tls-cert F --tls-key F` | 멀티 Mac 플릿용 사설 네트워크 HTTPS 리슨 |
| `--join URL --token-file F` | 다른 Mac에서 기존 플릿 보드에 합류 |
| `--no-launchd` / `--no-claude-mcp` / `--no-codex-mcp` | LaunchAgent 또는 특정 MCP 등록 건너뛰기 |
| `--dry-run` | 실제로 바꾸지 않고 예정된 변경 사항만 출력 |
| `./uninstall.sh` | 개인용 설치 제거 (데이터 유지, `--purge` 추가 시 데이터까지 삭제) |
| `./uninstall.sh --team` | 팀 모드 설치(`~/.dasks-team`)만 제거 |

</details>

<details>
<summary><strong>터미널 명령과 테스트</strong></summary>

```bash
# 터미널에서 카드 만들기, 작업 시작, PR 제출
dasks new web "문의 폼 추가" --body $'## Done criteria\n- 테스트 메일이 정상 발송된다'
dask ready --all          # 스펙 리뷰가 끝난 카드만 보려면 'dask ready'
dask begin web.t-contact-form --tool claude
dask submit web.t-contact-form --summary "문의 폼 추가"

# 타입체크와 Node 테스트 (아래 브라우저, Swift 테스트는 따로 실행)
npm ci && npm run verify

# 실제 브라우저로 보드 확인, 데스크톱과 휴대폰 크기 (임시 보드를 쓰며 내 보드는 건드리지 않음)
npx playwright install --only-shell chromium && npm run test:browser

# 키체인과 Touch ID 도우미 테스트 (Xcode 필요)
(cd secret && swift test)

# 릴리스 압축 파일 만들기
./scripts/package.sh
```

</details>

- **[처음 시작하기 튜토리얼](docs/tutorials/getting-started.md)** — 설치부터 첫 카드까지 단계별로 따라 하기
- **[팀 모드 가이드](docs/team.md)** — 팀 관리자용 설정: Tailscale, Slack, 클라우드 위임
- **[전체 문서 허브](docs/README.md)** — API, 카드 규칙, 아키텍처 문서 모음
- **AI 에이전트용 안내:** [`FOR_AGENTS.md`](FOR_AGENTS.md) · [`llms.txt`](llms.txt) · [`llms-full.txt`](llms-full.txt)

## 라이선스

[MIT](LICENSE). `public/ds/fonts`의 번들 폰트는 SIL Open Font License를 따릅니다.
