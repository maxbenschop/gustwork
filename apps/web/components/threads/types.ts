export interface ThreadComment {
  id: string;
  author: string;
  /** Written by the planning agent ("Addressed in Version 4"). */
  agent: boolean;
  /** Written by the person viewing: they may edit and delete it. */
  mine: boolean;
  body: string;
  createdAt: string;
  edited: boolean;
  /** Deleted while it had replies: shown as "Comment deleted". */
  deleted: boolean;
}

export interface PlanThread {
  id: string;
  kind: "comment" | "strike";
  quote: string;
  resolved: boolean;
  resolvedBy: string | null;
  anchor: "anchored" | "moved" | "outdated";
  /** The version the thread lives on now. */
  version: number;
  /** The version it was started on, once it has moved or gone outdated. */
  originVersion: number | null;
  /** The first comment, then replies, oldest first. */
  comments: ThreadComment[];
}

export interface Person {
  id: string;
  name: string;
}
