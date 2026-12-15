-- Read-only reporting views for MySQL 8.0.
-- These views are additive and do not change application tables or ORM models.
-- SQL SECURITY INVOKER keeps access subject to the querying account's grants.

CREATE OR REPLACE ALGORITHM = UNDEFINED
SQL SECURITY INVOKER
VIEW `v_movie_rating_summary` AS
SELECT
    m.`movieid`,
    m.`moviename`,
    COUNT(u.`userid`) AS `rating_count`,
    AVG(CASE WHEN u.`userid` IS NOT NULL THEN pr.`rating` END) AS `average_rating`
FROM `movieinfo` AS m
LEFT JOIN `personalratings` AS pr
    ON pr.`movieid` = m.`movieid`
LEFT JOIN `user` AS u
    ON u.`userid` = pr.`userid`
   AND u.`deleted_at` IS NULL
WHERE m.`deleted_at` IS NULL
GROUP BY m.`movieid`, m.`moviename`;

CREATE OR REPLACE ALGORITHM = UNDEFINED
SQL SECURITY INVOKER
VIEW `v_comment_moderation_summary` AS
SELECT
    mc.`moderation_status`,
    COUNT(*) AS `comment_count`
FROM `moviecomment` AS mc
WHERE mc.`deleted_at` IS NULL
GROUP BY mc.`moderation_status`;

CREATE OR REPLACE ALGORITHM = UNDEFINED
SQL SECURITY INVOKER
VIEW `v_report_status_summary` AS
SELECT
    cr.`status`,
    COUNT(*) AS `report_count`
FROM `commentreport` AS cr
INNER JOIN `moviecomment` AS mc
    ON mc.`commentid` = cr.`commentid`
   AND mc.`deleted_at` IS NULL
INNER JOIN `user` AS u
    ON u.`userid` = cr.`reporter_userid`
   AND u.`deleted_at` IS NULL
GROUP BY cr.`status`;

CREATE OR REPLACE ALGORITHM = UNDEFINED
SQL SECURITY INVOKER
VIEW `v_favorite_status_summary` AS
SELECT
    uf.`status`,
    COUNT(*) AS `favorite_count`
FROM `userfavorite` AS uf
INNER JOIN `user` AS u
    ON u.`userid` = uf.`userid`
   AND u.`deleted_at` IS NULL
INNER JOIN `movieinfo` AS m
    ON m.`movieid` = uf.`movieid`
   AND m.`deleted_at` IS NULL
WHERE uf.`deleted_at` IS NULL
GROUP BY uf.`status`;

CREATE OR REPLACE ALGORITHM = UNDEFINED
SQL SECURITY INVOKER
VIEW `v_recommendation_event_detail` AS
SELECT
    re.`eventid`,
    re.`event_type`,
    re.`created_at` AS `event_created_at`,
    ri.`recommendationid`,
    ri.`request_id`,
    ri.`userid`,
    ri.`movieid`,
    mi.`moviename`,
    ri.`position`,
    ri.`prediction_score`,
    ri.`recommendation_source`,
    ri.`algorithm_version`,
    ri.`generated_at`
FROM `recommendationevent` AS re
INNER JOIN `recommendationitem` AS ri
    ON ri.`recommendationid` = re.`recommendationid`
INNER JOIN `user` AS u
    ON u.`userid` = ri.`userid`
   AND u.`deleted_at` IS NULL
INNER JOIN `movieinfo` AS mi
    ON mi.`movieid` = ri.`movieid`
   AND mi.`deleted_at` IS NULL;

CREATE OR REPLACE ALGORITHM = UNDEFINED
SQL SECURITY INVOKER
VIEW `v_admin_operation_summary` AS
SELECT
    al.`adminid`,
    au.`username` AS `admin_username`,
    au.`role` AS `admin_role`,
    au.`deleted_at` AS `admin_deleted_at`,
    al.`action`,
    COUNT(*) AS `operation_count`,
    MIN(al.`created_at`) AS `first_operation_at`,
    MAX(al.`created_at`) AS `last_operation_at`
FROM `adminoperationlog` AS al
INNER JOIN `adminuser` AS au
    ON au.`adminid` = al.`adminid`
GROUP BY
    al.`adminid`,
    au.`username`,
    au.`role`,
    au.`deleted_at`,
    al.`action`;

-- Rollback (run manually if these views need to be removed):
-- DROP VIEW IF EXISTS `v_admin_operation_summary`;
-- DROP VIEW IF EXISTS `v_recommendation_event_detail`;
-- DROP VIEW IF EXISTS `v_favorite_status_summary`;
-- DROP VIEW IF EXISTS `v_report_status_summary`;
-- DROP VIEW IF EXISTS `v_comment_moderation_summary`;
-- DROP VIEW IF EXISTS `v_movie_rating_summary`;
