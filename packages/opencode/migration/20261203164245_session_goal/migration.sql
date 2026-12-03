CREATE TABLE `session_goal` (
	`session_id` text PRIMARY KEY,
	`objective` text NOT NULL,
	`status` text NOT NULL,
	`revision` text NOT NULL,
	CONSTRAINT `fk_session_goal_session_id_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON DELETE CASCADE
);
