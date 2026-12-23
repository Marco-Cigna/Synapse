-- A database made by Synapse 0.1, with sample conversations.
BEGIN TRANSACTION;
CREATE TABLE items(kind TEXT, id TEXT, payload TEXT NOT NULL, PRIMARY KEY(kind,id));
INSERT INTO "items" VALUES('threads','t2','{"id": "t2", "project": "p2", "title": "Packing list", "messages": [{"role": "user", "content": "What should I pack?"}, {"role": "assistant", "by": "Local model", "provider": "local", "time": 1766400000000, "content": "A raincoat."}]}');
INSERT INTO "items" VALUES('threads','t1','{"id": "t1", "project": "p1", "title": "Tea notes", "messages": [{"role": "user", "content": "How long should green tea steep?"}, {"role": "assistant", "by": "Local model", "provider": "local", "time": 1766400000000, "content": "Two minutes."}]}');
INSERT INTO "items" VALUES('projects','p1','{"id": "p1", "name": "Kitchen", "path": "", "team": {}}');
INSERT INTO "items" VALUES('projects','p2','{"id": "p2", "name": "Travel", "path": "", "team": {}}');
INSERT INTO "items" VALUES('tasks','KIT-1-0000','{"id": "KIT-1-0000", "thread": "t1", "origin": "t1", "title": "Compare teas", "brief": "List three teas.", "assignee": "local", "status": "Queued"}');
CREATE TABLE limits(
    provider TEXT, kind TEXT, status TEXT, used REAL, resets INTEGER,
    PRIMARY KEY(provider, kind));
CREATE TABLE profiles(rev INTEGER PRIMARY KEY, payload TEXT);
INSERT INTO "profiles" VALUES(1,'{"version":2,"default":"local","models":{"local":{"label":"Local model","path":"","runtime":"vulkan","layers":-1,"threads":0,"batchThreads":0,"context":8192,"output":1024,"temperature":0.3,"topP":0.95,"minP":0.05,"seed":-1,"cacheMiB":256,"flash":"auto","kv":"f16"}},"cli":{"codex":{"enabled":false,"model":"","window":0},"claude":{"enabled":false,"model":"","window":0},"antigravity":{"enabled":false,"model":"","window":0}},"localOnly":true,"autoCompact":true,"instructions":"","firstToken":180,"stall":60,"idleMinutes":15}');
INSERT INTO "profiles" VALUES(2,'{"version":2,"default":"local","models":{"local":{"label":"Local model","path":"","runtime":"vulkan","layers":-1,"threads":0,"batchThreads":0,"context":8192,"output":1024,"temperature":0.3,"topP":0.95,"minP":0.05,"seed":-1,"cacheMiB":256,"flash":"auto","kv":"f16"}},"cli":{"codex":{"enabled":false,"model":"","window":0},"claude":{"enabled":false,"model":"","window":0},"antigravity":{"enabled":false,"model":"","window":0}},"localOnly":true,"autoCompact":true,"instructions":"Answer briefly.","firstToken":180,"stall":60,"idleMinutes":15}');
CREATE TABLE usage(
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, provider TEXT NOT NULL,
    model TEXT NOT NULL, cloud INTEGER NOT NULL, kind TEXT NOT NULL,
    thread TEXT NOT NULL, status TEXT NOT NULL, input INTEGER, cached INTEGER,
    output INTEGER, reasoning INTEGER, cost REAL, seconds REAL);
INSERT INTO "usage" VALUES(1,1766400000,'local','Local model',0,'generate','t1','done',52,0,8,NULL,NULL,1.5);
CREATE TABLE workspace(id INTEGER PRIMARY KEY, payload TEXT);
INSERT INTO "workspace" VALUES(1,'{"current": "t1", "paused": false, "threads": ["t2", "t1"], "projects": ["p1", "p2"], "tasks": ["KIT-1-0000"], "_layout": 2}');
CREATE INDEX usage_at ON usage(at);
CREATE INDEX usage_thread ON usage(thread);
COMMIT;
