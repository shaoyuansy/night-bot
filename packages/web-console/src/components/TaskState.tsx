import { RiCheckboxCircleLine, RiPulseLine, RiSendPlaneLine, RiTimeLine } from '@remixicon/react';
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
  completed: {label: '待跟进', icon: RiCheckboxCircleLine},
  delivered: {label: '已交付', icon: RiSendPlaneLine},
  closed: {label: '已关闭', icon: ClosedFlag},
} as const;

export type TaskState = keyof typeof taskStates;

export function isTaskState(value: string | undefined): value is TaskState {
  return value !== undefined && Object.hasOwn(taskStates, value);
}

const stateClass = (state: TaskState) => `task-state task-state--${state}`;

export function TaskStateGlyph({ state }: { state: TaskState }) {
  const Icon = taskStates[state].icon;
  return <span className={`task-glyph ${stateClass(state)}`} aria-hidden="true"><Icon size={19} /></span>;
}

export function TaskStateBadge({ state, showIcon = false }: { state: TaskState; showIcon?: boolean }) {
  const { label, icon: Icon } = taskStates[state];
  return <Badge className={stateClass(state)} tone={state === 'running' ? 'info' : state === 'completed' ? 'success' : 'neutral'}>
    {showIcon && state !== 'running' && <span className="task-state-badge-icon" aria-hidden="true"><Icon size={14} /></span>}
    {label}
  </Badge>;
}
