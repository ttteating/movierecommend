ALTER TABLE `recommendationitem`
  ADD COLUMN `recommendation_source` varchar(30) NULL AFTER `algorithm_version`;
