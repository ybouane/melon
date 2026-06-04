/**
 * Branded identifier types. Nominal typing so a SpaceId can't be passed where a
 * ProfileId is expected, even though both are strings at runtime.
 */

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

export type SpaceId = Brand<string, "SpaceId">;
export type ProfileId = Brand<string, "ProfileId">;
export type TabId = Brand<string, "TabId">;
export type ResourceId = Brand<string, "ResourceId">;
export type AgentRunId = Brand<string, "AgentRunId">;
export type TerminalId = Brand<string, "TerminalId">;
export type TaskId = Brand<string, "TaskId">;
export type NoteId = Brand<string, "NoteId">;

export const asSpaceId = (s: string): SpaceId => s as SpaceId;
export const asProfileId = (s: string): ProfileId => s as ProfileId;
export const asTabId = (s: string): TabId => s as TabId;
export const asResourceId = (s: string): ResourceId => s as ResourceId;
export const asAgentRunId = (s: string): AgentRunId => s as AgentRunId;
export const asTerminalId = (s: string): TerminalId => s as TerminalId;
export const asTaskId = (s: string): TaskId => s as TaskId;
export const asNoteId = (s: string): NoteId => s as NoteId;
