// Types only: what the server sends must have the fields the pages read (board-types.ts). It is checked with the server
// (tsconfig.json), as the server's types need Node's; the browser modules are checked without them.
import type { Alarm } from '../src/lib/alarm-store.ts';
import type { Ask } from '../src/lib/asks.ts';
import type { ChatMessage, Lease } from '../src/lib/captain.ts';
import type { TouchesCollision } from '../src/lib/claim-guard.ts';
import type { Activity } from '../src/lib/collab.ts';
import type { DecisionRequest } from '../src/lib/decisions.ts';
import type { DelegateProviderSummary, DelegateRunRecord } from '../src/lib/delegate.ts';
import type { EvidenceBundle } from '../src/lib/evidence.ts';
import type { Heartbeat } from '../src/lib/fleet.ts';
import type { HandoffDelta, WorkSummary } from '../src/lib/handoff-types.ts';
import type { Idea } from '../src/lib/idea-store.ts';
import type { LiveWindow } from '../src/lib/live-window.ts';
import type { GoalMilestones } from '../src/lib/milestones.ts';
import type { ProjectSummary } from '../src/lib/projects.ts';
import type { Rollup } from '../src/lib/rollup.ts';
import type { StuckReport } from '../src/lib/stuck.ts';
import type { Summary } from '../src/lib/summary.ts';
import type { ChannelSyncRow } from '../src/lib/sync-store.ts';
import type { TeamTokenRecord } from '../src/lib/team-tokens.ts';
import type { buildTriage } from '../src/lib/triage.ts';
import type { View } from '../src/lib/view-config.ts';
import type * as Page from './board-types.ts';

/** Does not compile when `Server` lacks a field of `Read` or has it as another type. */
type Sends<Server extends Read, Read> = [Server, Read];

export type Checked = [
  Sends<Rollup, Page.Board['rollup']>, Sends<GoalMilestones[], Page.Board['milestones']>, Sends<StuckReport, NonNullable<Page.Board['stuck']>>,
  Sends<ProjectSummary, Page.Project>, Sends<TouchesCollision[], NonNullable<Page.Board['collisions']>>,
  Sends<DecisionRequest, NonNullable<Page.Card['decision_request']>>, Sends<Ask, Page.AskShape>,
  Sends<Activity, Page.Activity>, Sends<Alarm, Page.Alarm>, Sends<WorkSummary, Page.WorkSummary>, Sends<HandoffDelta, Page.HandoffDelta>,
  Sends<EvidenceBundle, Page.Evidence>, Sends<LiveWindow, Page.LiveWindow>,
  Sends<DelegateRunRecord, Page.DelegateRun>, Sends<DelegateProviderSummary, Page.Delegates['providers'][number]>,
  Sends<Omit<View, 'widgets'>, Omit<Page.View, 'widgets'>>, Sends<Idea, Page.Idea>, Sends<Summary, Page.Summary>, Sends<ReturnType<typeof buildTriage>, Page.Triage>,
  Sends<Omit<TeamTokenRecord, 'listening'>, Omit<Page.TeamToken, 'listening'>>, Sends<ChannelSyncRow, Page.SlackSync>,
  Sends<Omit<Heartbeat, 'state'>, Omit<Page.Fleet['machines'][number], 'state' | 'behind'>>, Sends<Lease, NonNullable<Page.Captain['lease']>>,
  Sends<ChatMessage[], Page.CaptainChat['messages']>,
];
