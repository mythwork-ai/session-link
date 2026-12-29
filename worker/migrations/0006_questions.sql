-- A question to the whole team with a few choices, one answer per person, and the brief it is about.
CREATE TABLE questions (
  id          TEXT PRIMARY KEY,
  author_id   TEXT NOT NULL REFERENCES authors(id),
  question    TEXT NOT NULL,                       -- one line, <= 200 chars
  options     TEXT NOT NULL,                       -- [{label, path: [...]}], 2 to 4
  brief       TEXT,                                -- markdown, scrubbed, <= 16 KB
  repo        TEXT,
  client_id   TEXT NOT NULL,
  slack       TEXT NOT NULL DEFAULT 'off' CHECK (slack IN ('off','sent','failed')),
  created_at  INTEGER NOT NULL,
  closed_at   INTEGER,
  expires_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX questions_client ON questions(author_id, client_id);

CREATE TABLE answers (
  question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  author_id   TEXT NOT NULL REFERENCES authors(id),
  choice      INTEGER,                             -- place in options; NULL = only their own words
  words       TEXT,                                -- one line, <= 200 chars
  answered_at INTEGER NOT NULL,
  PRIMARY KEY (question_id, author_id)
);
