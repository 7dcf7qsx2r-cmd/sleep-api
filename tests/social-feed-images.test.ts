import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const workDir = mkdtempSync(join(tmpdir(), 'sleep-api-social-images-'));
const oldDirectory = process.cwd();
const author = '00000000-0000-4000-8000-000000001101';
const follower = '00000000-0000-4000-8000-000000001102';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB+0AAAAASUVORK5CYII=',
  'base64',
);
let app: ReturnType<typeof import('../src/app.js').createApp>;
let db: typeof import('../src/db/client.js');
let authorToken: string;
let followerToken: string;

before(async () => {
  process.chdir(workDir);
  process.env.USE_PGLITE = '1';
  process.env.PGLITE_DATA_DIR = join(workDir, 'db');
  process.env.JWT_SECRET = 'local-social-images-integration-secret';
  db = await import('../src/db/client.js');
  await (await import('../src/db/migrate.js')).runMigrations();
  app = (await import('../src/app.js')).createApp();
  const { signToken } = await import('../src/lib/jwt.js');
  authorToken = await signToken({ sub: author, type: 'user' });
  followerToken = await signToken({ sub: follower, type: 'user' });
  for (const id of [author, follower]) {
    await db.query('INSERT INTO users (id, username, password_hash) VALUES ($1, $2, $3)', [id, id, 'unused']);
  }
  await db.query('INSERT INTO user_follows (follower_id, followed_id) VALUES ($1, $2)', [follower, author]);
});

after(async () => {
  await db?.closeDb();
  process.chdir(oldDirectory);
  rmSync(workDir, { recursive: true, force: true });
});

function publish(images: unknown) {
  return app.request('/social/feed', {
    method: 'POST',
    headers: { Authorization: `Bearer ${authorToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'milestone', content: { text: '分享测试图片', images } }),
  });
}

test('uploaded image is readable from the follower feed on another session', async () => {
  const body = new FormData();
  body.append('file', new Blob([png], { type: 'image/png' }), 'social-fixture.png');
  const upload = await app.request('/social/uploads/images', {
    method: 'POST', headers: { Authorization: `Bearer ${authorToken}` }, body,
  });
  assert.equal(upload.status, 200);
  const { url } = await upload.json() as { url: string };
  assert.match(url, /^\/uploads\/social\/images\//);
  assert.equal((await publish([url])).status, 201);

  const feed = await app.request('/social/feed', { headers: { Authorization: `Bearer ${followerToken}` } });
  assert.equal(feed.status, 200);
  const { posts } = await feed.json() as { posts: { content_json: { images: string[] } }[] };
  assert.deepEqual(posts[0]?.content_json.images, [url]);

  const image = await app.request(url);
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type') ?? '', /^image\/png/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
});

test('unshareable references are rejected before a post is saved', async () => {
  for (const image of ['file:///photo.png', 'content://photo', 'blob:fixture', 'ph://photo', 'unqualified.png']) {
    assert.equal((await publish([image])).status, 400, image);
  }
  assert.equal((await publish(['https://images.example.test/sleep.png'])).status, 201);
  assert.equal((await publish(undefined)).status, 201);
});
