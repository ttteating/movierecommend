-- Preserve future rating changes for point-in-time recommendation evaluation.
-- Existing current ratings become a baseline at migration time. Earlier rating
-- revisions cannot be reconstructed from personalratings.
CREATE TABLE `personalratingevent` (
  `eventid` bigint NOT NULL AUTO_INCREMENT,
  `userid` int NOT NULL,
  `movieid` int NOT NULL,
  `rating` int NULL,
  `event_type` varchar(20) NOT NULL,
  `recorded_at` datetime(6) NOT NULL,
  PRIMARY KEY (`eventid`),
  KEY `idx_ratingevent_user_movie_time` (`userid`, `movieid`, `recorded_at`),
  KEY `idx_ratingevent_time` (`recorded_at`),
  CONSTRAINT `fk_ratingevent_user` FOREIGN KEY (`userid`) REFERENCES `user` (`userid`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_ratingevent_movie` FOREIGN KEY (`movieid`) REFERENCES `movieinfo` (`movieid`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `chk_ratingevent_type` CHECK (`event_type` IN ('set', 'delete')),
  CONSTRAINT `chk_ratingevent_rating` CHECK (`rating` IS NULL OR (`rating` >= 1 AND `rating` <= 5))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT INTO `personalratingevent` (`userid`, `movieid`, `rating`, `event_type`, `recorded_at`)
SELECT `userid`, `movieid`, `rating`, 'set', CURRENT_TIMESTAMP(6)
FROM `personalratings`;
