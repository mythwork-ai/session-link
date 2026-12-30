-- The record keeps a year of rows, so the lists need an index that ends in time order.
CREATE INDEX updates_recent ON updates(updated_at, id);
CREATE INDEX updates_decisions ON updates(repo, updated_at) WHERE kind = 'decision';
CREATE INDEX updates_by_author ON updates(author_id, updated_at, id);
