<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Dasks — 사람과 AI 코딩 에이전트가 함께 쓰는 작업 보드" src="docs/assets/banner-light.svg" width="100%">
</picture>

[![CI](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/drake-agent/dasks-kit)](https://github.com/drake-agent/dasks-kit/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-ready-lightgrey.svg)](#시작하기)

[English](README.md) · **한국어**

# AI 코딩 에이전트와 함께 일하는 작업 보드

> **사람의 주의력은 가장 귀한 자원입니다.**
> 반복 작업은 AI 에이전트에게 맡기고, 사람은 정말 결정이 필요할 때만 확인하세요.

**Dasks**는 **Claude Code**, **Codex** 같은 AI 코딩 에이전트와 함께 쓰는 가벼운 macOS 작업 보드입니다. **혼자** 쓸 수도 있고, **팀**이 함께 운영할 수도 있습니다.

채팅창마다 매번 같은 배경 설명을 반복할 필요 없이, 할 일을 카드 한 장으로 적어 두세요. 에이전트가 카드를 가져가 코드를 작성하고, 다른 AI 모델의 리뷰와 시크릿 검사까지 마친 뒤 **검증 결과와 함께 Draft PR**로 올려 줍니다. **사람은 '오늘(Today)' 화면에서 요약만 보고 머지할지 결정하면 됩니다.**

<img alt="오늘 화면: 내가 결정할 항목, 진행 중인 작업, 완료된 카드" src="docs/assets/today.png" width="100%">

[왜 Dasks인가요?](#왜-dasks인가요) · [어떻게 쓰나요?](#어떻게-쓰나요) · [시작하기](#시작하기) · [팀으로 쓰기](#팀으로-쓰기) · [안전장치](#기본으로-들어있는-안전장치) · [문서](#문서)

---

## 왜 Dasks인가요?

- **AI에게 같은 설명을 반복하지 마세요.** 목표, 요구사항, 진행 기록이 카드 한 장에 모여 있어 어떤 에이전트가 이어받아도 맥락이 끊기지 않습니다.
- **마음대로 머지되는 일이 없습니다.** 에이전트는 항상 *Draft PR*만 엽니다. 최종 승인과 머지는 반드시 사람이 합니다.
- **쓰고 싶은 AI 도구를 자유롭게 쓰세요.** 팀원마다 Claude Code든 Codex든 각자 편한 에이전트를 그대로 연결해 쓸 수 있습니다.
- **가볍고 안전하게 내 Mac에.** 별도 클라우드 구독 없이 모든 데이터가 내 Mac의 읽기 쉬운 파일로 저장됩니다.

---

## 어떻게 쓰나요?

하루의 흐름은 딱 3단계입니다.

### 1. 카드를 적습니다
만들고 싶은 기능을 짧은 카드로 적습니다. (예: *"웹사이트에 문의 폼 추가하기"*)

### 2. 에이전트에게 시킵니다
Claude Code나 Codex에 평소처럼 말하면 됩니다.
- *"Dasks 카드 목록 보여줘"*
- *"`web.t-contact-form` 작업해줘"*
- *"`web.t-contact-form` PR을 Codex가 리뷰하게 해줘"*
- *"지금 내가 결정할 거 뭐 있어?"*

*(원하면 백그라운드 러너를 켜 두고 자리를 비운 사이 에이전트가 자동으로 카드를 처리하게 할 수도 있습니다.)*

### 3. **오늘(Today)** 탭에서 한눈에 보고 승인합니다
에이전트가 올려 둔 PR이나 질문은 **무엇을 바꿨는지 / 왜 바꿨는지 / 무엇을 확인하면 되는지 / 추천안**으로 정리되어 올라옵니다. 한 화면에서 확인하고 클릭 한 번으로 승인하거나 수정을 요청하세요.

<img alt="홈 화면: 내가 확인할 항목, 진행 중인 카드, 프로젝트 진행률" src="docs/assets/home.png" width="100%">

<img alt="보드 화면: 프로젝트별 카드를 상태별로 한눈에 보기" src="docs/assets/board.png" width="100%">

---

## 시작하기

내 상황에 맞는 방법 하나만 골라 따라 하세요.

### A. 팀 보드에 합류하는 팀원이라면? *(30초 — 설치할 것 없음)*

1. 팀 관리자가 공유해 준 팀 보드 주소(예: `https://dasks.your-tailnet.ts.net`)를 브라우저로 엽니다.
2. 상단 **Agent tokens** → **Create** → **Copy prompt**를 클릭합니다.
3. 복사된 내용을 **Claude Code**나 **Codex**에 그대로 붙여넣습니다.

끝입니다! 에이전트가 연결되면 화면에 초록색 **Listening** 배지가 켜지고, 언제든 **Disconnect** 버튼으로 즉시 연결을 끊을 수 있습니다.

---

### B. 내 Mac에서 혼자 쓰고 싶다면? *(2분)*

> macOS + `Node.js` (22.23.4 이상), `git`, `python3`, `gitleaks` (`brew install gitleaks`)가 필요합니다.

**가장 쉬운 방법 — AI 에이전트에게 설치 맡기기.** Claude Code나 Codex에 아래 문장을 붙여넣으세요:

```text
https://github.com/drake-agent/dasks-kit 의 FOR_AGENTS.md를 따라 Dasks를 설치하고, 첫 카드를 보여줘.
```

**또는 터미널에서 직접 설치:**

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh
open http://127.0.0.1:4747
```

로그인용 암호 문구(12자 이상)를 정하면 샘플 카드(`demo.t-hello`)가 준비되고 Claude Code·Codex 연결까지 자동으로 끝납니다.

---

### C. 우리 팀용 보드를 띄우는 관리자라면? *(5분)*

팀 보드를 돌릴 Mac에서 명령어 한 줄만 실행하세요:

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh --team \
  --owner alex \
  --owner-login alex@acme.com \
  --tailscale-host dasks.your-tailnet.ts.net
```

그다음 딱 두 가지만 하면 팀 양도 준비 완료입니다.
1. `~/.dasks-team/data/config.json`의 `team.members`에 **팀원을 추가**하고 서버를 재시작합니다.
2. 설치 마지막에 출력되는 `tailscale serve` 명령어를 실행한 뒤, 팀원들에게 `https://dasks.your-tailnet.ts.net` 주소를 공유하세요.

> [!NOTE]
> **같은 Mac에서 개인 Dasks 보드도 쓰고 있나요?** 걱정하지 마세요. `--team`은 완전히 분리된 폴더(`~/.dasks-team`, 포트 `4748`)에 설치되므로 개인 보드와 데이터·토큰이 절대 섞이지 않습니다.

---

## 팀으로 쓰기

Dasks 팀 모드는 각자 자기 에이전트를 자유롭게 쓰는 소규모 고자율성 팀에 맞춰져 있습니다.

- **모든 카드의 주인은 사람입니다.** 에이전트는 팀원 명의로 일하며 화면과 Slack에 **`claude via mina`**, **`codex via alex`**처럼 누가 시킨 작업인지 명확히 표시됩니다.
- **팀원은 30초 만에 바로 합류합니다.** Tailscale로 자동 로그인한 뒤 **Copy prompt** 한 번만 붙여넣으면 별도 설치 없이 바로 작업을 시작할 수 있습니다.
- **아이디어는 자유롭게, 팀 공유는 승인 후에.** 누구나 새 프로젝트를 제안하고 자기 에이전트로 바로 프로토타입을 만들 수 있습니다. 프로젝트 Owner가 **승인** 버튼을 누르면 정식 팀 프로젝트가 되어 팀 Slack 알림과 공유 리소스가 열립니다.
- **파일 충돌 자동 경고.** 두 팀원의 에이전트가 동시에 같은 파일을 건드리려 하면 화면 상단에 경고 배너가 떠서 작업이 꼬이는 것을 미리 막아 줍니다.
- **GitHub 열기 전에 검증 결과 확인.** 어떤 테스트와 체크를 통과했는지(Evidence) 카드 안에서 바로 확인하고 리뷰할 수 있습니다.
- **선택형 Slack 알림.** 프로젝트 승인 요청이나 PR 리뷰 준비 알림을 Slack으로 받을 수 있고, 원하는 채널에서 `/dask sync accept`로 동의한 채널만 연동됩니다.

자세한 팀 운영·Slack·클라우드 위임 설정은 **[팀 모드 가이드](docs/team.md)**를 참고하세요.

---

## 기본으로 들어있는 안전장치

| 약속 | 실제 동작 방식 |
|---|---|
| **머지는 오직 사람만** | 일반 에이전트는 *Draft PR*만 열고 직접 머지하지 못합니다. 승인은 로그인한 사람만 보드 UI에서 할 수 있고, 채팅 메시지는 승인으로 인정되지 않습니다. *(개인/플릿용 선택 기능인 Captain을 `auto_merge` 또는 `hands-off`로 명시 활성화한 경우에만 CI·교차 리뷰·risk-path 조건을 모두 통과한 PR을 자동 머지합니다.)* |
| **푸시 전 시크릿 자동 검사** | 코드가 GitHub로 나가기 전에 `gitleaks`가 API 키나 비밀번호 유출을 먼저 차단합니다. |
| **맥락 없이 질문 금지** | 에이전트가 리뷰를 요청하거나 질문할 때는 *무엇·왜·할 일·추천·이후* 요약을 반드시 채워야 합니다. |
| **원클릭 즉시 연결 해제** | 모든 에이전트는 권한이 제한된 토큰으로 동작하며, **Disconnect** 한 번으로 즉시 차단됩니다. |

---

## 더 쓰고 싶을 때 (선택 기능)

처음에는 보드 + 내 에이전트 연결만으로 가볍게 시작하세요. 필요해지면 아래 기능을 하나씩 켤 수 있습니다.

- **자동 카드 러너 ([docs/runner.md](docs/runner.md))** — 자리를 비운 사이 준비된 카드를 자동으로 구현하고 교차 모델 리뷰 후 Draft PR을 열어 줍니다. 진행 상황은 카드 안의 라이브 창에서 실시간으로 볼 수 있습니다.

  <p align="center">
    <img alt="카드 안의 라이브 진행 창: 에이전트 작업 단계와 변경 내용" src="docs/assets/live-window.jpg" width="480">
  </p>

- **Touch ID 시크릿 주입 ([docs/secrets.md](docs/secrets.md))** — API 키를 macOS Keychain에 보관하고 Touch ID 승인 시에만 실행 환경에 주입해 채팅이나 코드에 키가 남지 않게 합니다.
- **멀티 Mac 플릿 & 캡틴 ([docs/fleet.md](docs/fleet.md), [docs/captain.md](docs/captain.md))** — 여러 대의 Mac을 하나의 보드에 연결해 병렬로 작업을 돌립니다.
- **자체 호스팅 CI 러너 ([docs/ci-runners.md](docs/ci-runners.md))** — 내 Mac에서 GitHub Actions 작업을 동시 실행 수 상한에 맞춰 돌립니다.

---

## 문서

<details>
<summary><strong>설치 / 삭제 전체 옵션 보기</strong></summary>

| 옵션 | 설명 |
|---|---|
| `./install.sh` | 개인용 보드 설치 (`~/.dasks`, 포트 `4747`), CLI·스킬·MCP 자동 설정 |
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
| `./uninstall.sh --team` | 팀 모드 설치(`~/.dasks-team`)만 깔끔하게 제거 |

</details>

<details>
<summary><strong>터미널 명령어 &amp; 테스트 실행</strong></summary>

```bash
# 터미널에서 카드 생성 → 조회 → 작업 시작 → PR 제출
dasks new web "문의 폼 추가" --body $'## Done criteria\n- 테스트 메일이 정상 발송된다'
dask ready --all          # 스펙 리뷰가 끝난 카드만 보려면 'dask ready'
dask begin web.t-contact-form --tool claude
dask submit web.t-contact-form --summary "문의 폼 추가"

# 전체 테스트 및 타입체크 실행
npm ci && npm run verify

# 배포용 압축 파일 패키징
./scripts/package.sh
```

</details>

- **[처음 시작하기 튜토리얼](docs/tutorials/getting-started.md)** — 설치부터 첫 카드 완료까지 차근차근 따라하기
- **[팀 모드 가이드](docs/team.md)** — 팀 관리자 세팅, Tailscale, Slack, 클라우드 위임 상세 안내
- **[전체 문서 허브](docs/README.md)** — API, 카드 규칙, 아키텍처 등 모든 문서 모음
- **AI 에이전트용 안내:** [`FOR_AGENTS.md`](FOR_AGENTS.md) · [`llms.txt`](llms.txt) · [`llms-full.txt`](llms-full.txt)

## 라이선스

[MIT](LICENSE). `public/ds/fonts`의 번들 폰트는 SIL Open Font License를 따릅니다.
