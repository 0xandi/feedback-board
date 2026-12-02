-- Board data as it looked at schema version 9. <schema> is the board schema.
-- alice: a published, planned feature (bob voted, alice follows it and has an
-- unseen stage change) and an unpublished bug of her own. Times are relative to
-- now(): updates only show stage changes inside the retention window.
INSERT INTO <schema>.cards (id, author_id, kind, title, body, stage, stage_changed_at, published_at, vote_count, weight, created_at, updated_at)
VALUES ('00000000-0000-4000-8000-000000000001', 'alice', 'feature', 'Dark mode', 'Please', 'planned', now() - interval '1 day', now() - interval '3 days', 1, 1, now() - interval '3 days', now() - interval '1 day');
INSERT INTO <schema>.cards (id, author_id, kind, title, created_at, updated_at)
VALUES ('00000000-0000-4000-8000-000000000002', 'alice', 'bug', 'Login fails', now() - interval '3 days', now() - interval '3 days');
INSERT INTO <schema>.votes (card_id, user_id, created_at) VALUES ('00000000-0000-4000-8000-000000000001', 'bob', now() - interval '3 days');
INSERT INTO <schema>.follows (user_id, card_id, seen_at, created_at) VALUES ('alice', '00000000-0000-4000-8000-000000000001', now() - interval '3 days', now() - interval '3 days');
INSERT INTO <schema>.card_events (card_id, type, from_stage, to_stage, at) VALUES ('00000000-0000-4000-8000-000000000001', 'stage', 'received', 'planned', now() - interval '1 day');
INSERT INTO <schema>.withdrawals (ref, attempts, created_at) VALUES ('EXP-1', 1, now() - interval '1 day');
UPDATE <schema>.cards SET shareable = true WHERE id = '00000000-0000-4000-8000-000000000001';
INSERT INTO <schema>.rate_limits (user_id, action, window_start, count) VALUES ('key:agent', 'operator', now() - interval '1 hour', 5);
UPDATE <schema>.cards SET sync_attempts = 1, sync_error = 'exponential: Field too long', next_file_at = now() + interval '1 minute' WHERE id = '00000000-0000-4000-8000-000000000002';
INSERT INTO <schema>.rate_limits (user_id, action, window_start, count) VALUES ('alice', 'similar', now() - interval '1 day', 3);
UPDATE <schema>.cards SET imported = true WHERE id = '00000000-0000-4000-8000-000000000002';
UPDATE <schema>.cards SET by_team = false WHERE id = '00000000-0000-4000-8000-000000000001';
-- An operator decision and an operator rewrite on the feature, an unpublish decision on the bug.
UPDATE <schema>.cards SET operator_published = true, operator_text = true WHERE id = '00000000-0000-4000-8000-000000000001';
UPDATE <schema>.cards SET operator_published = false WHERE id = '00000000-0000-4000-8000-000000000002';
