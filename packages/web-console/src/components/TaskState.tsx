import { RiCheckboxCircleLine, RiFileSearchLine, RiPulseLine, RiSendPlaneLine, RiTimeLine } from '@remixicon/react';
import { Badge } from './BoardPrimitives';

function ClosedFlag({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 21V3l14 6-14 6" />
  </svg>;
}

export const taskStates = {
  'not-running': {label: '未在执行', icon: RiTimeLine},
  running: {label: '执行中', icon: RiPulseLine},
  completed: {label: '已完成', icon: RiCheckboxCircleLine},
  'review-pending': {label: '待复核', icon: RiFileSearchLine},
  'follow-up': {label: '待跟进', icon: RiCheckboxCircleLine},
  delivered: {label: '已交付', icon: RiSendPlaneLine},
  closed: {label: '已关闭', icon: ClosedFlag},
} as const;

export type TaskState = keyof typeof taskStates;

export function isTaskState(value: string | undefined): value is TaskState {
  return value !== undefined && Object.hasOwn(taskStates, value);
}

// Review pending is a display label, not a lifecycle value or a task filter.
export function taskPageState(value: string, pendingFollowUp?: boolean): TaskState | string {
  if (pendingFollowUp) return 'follow-up';
  return value === 'completed' ? 'review-pending' : value;
}

const stateClass = (state: TaskState) => `task-state task-state--${state}`;

export function TaskStateGlyph({ state }: { state: TaskState }) {
  const Icon = taskStates[state].icon;
  return <span className={`task-glyph ${stateClass(state)}`} aria-hidden="true"><Icon size={19} /></span>;
}

export function TaskStateBadge({ state, showIcon = false }: { state: TaskState; showIcon?: boolean }) {
  const { label, icon: Icon } = taskStates[state];
  return <Badge className={stateClass(state)} tone={state === 'running' ? 'info' : state === 'completed' || state === 'follow-up' ? 'success' : 'neutral'}>
    {showIcon && state !== 'running' && <span className="task-state-badge-icon" aria-hidden="true"><Icon size={14} /></span>}
    {label}
  </Badge>;
}
