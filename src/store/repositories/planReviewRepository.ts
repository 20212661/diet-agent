import { getDatabase } from "../database.js";

/** 用户说过"不用管"的事。 */
export function getDismissedReviewTopics(userId: string): Set<string> {
  const rows = getDatabase().prepare("SELECT topic FROM plan_review_dismissals WHERE user_id = ?").all(userId) as { topic: string }[];
  return new Set(rows.map((row) => row.topic));
}

export function dismissReviewTopic(userId: string, topic: string, pruneBefore: string): void {
  const db = getDatabase();
  db.prepare("DELETE FROM plan_review_dismissals WHERE user_id = ? AND dismissed_at < ?").run(userId, pruneBefore);
  db.prepare("INSERT OR REPLACE INTO plan_review_dismissals (user_id, topic, dismissed_at) VALUES (?, ?, ?)").run(userId, topic, new Date().toISOString());
}
