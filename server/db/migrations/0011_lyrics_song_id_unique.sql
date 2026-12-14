UPDATE `lyrics`
SET
  `lrc_path` = COALESCE(
    NULLIF(TRIM(`lrc_path`), ''),
    (SELECT l2.`lrc_path` FROM `lyrics` l2 WHERE l2.`song_id` = `lyrics`.`song_id` AND l2.`lrc_path` IS NOT NULL AND TRIM(l2.`lrc_path`) != '' ORDER BY l2.`id` ASC LIMIT 1),
    `lrc_path`
  ),
  `elrc_path` = COALESCE(
    NULLIF(TRIM(`elrc_path`), ''),
    (SELECT l2.`elrc_path` FROM `lyrics` l2 WHERE l2.`song_id` = `lyrics`.`song_id` AND l2.`elrc_path` IS NOT NULL AND TRIM(l2.`elrc_path`) != '' ORDER BY l2.`id` ASC LIMIT 1)
  )
WHERE `id` IN (
  SELECT MIN(`id`)
  FROM `lyrics`
  GROUP BY `song_id`
  HAVING COUNT(*) > 1
);
--> statement-breakpoint
DELETE FROM `lyrics`
WHERE `id` NOT IN (
  SELECT MIN(`id`)
  FROM `lyrics`
  GROUP BY `song_id`
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `lyrics_song_id_unique` ON `lyrics` (`song_id`);
