import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';

test('preparación, borradores y seguimiento por HTTP', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'postular-applications-'));
  process.env.JOB_DATA_PATH = join(directory, 'jobs.json');
  const { app } = await import('../src/server.mjs');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, method = 'GET', body) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  const jobs = [];
  for (const [index, score] of [71, 95, 86, 30].entries()) {
    const response = await request('/jobs', 'POST', {
      titulo: `Desarrollo ${index}`, empresa: 'Empresa',
      link: `https://www.linkedin.com/jobs/view/${index + 1}`, match_score: score,
    });
    assert.equal(response.status, 201);
    jobs.push(response.body);
  }
  const batch = {
    platforms: ['linkedin'], min_score: 70, limit: 25,
    profile: { fullName: 'Persona de prueba', email: 'prueba@example.com' },
  };

  await t.test('solo prepara los IDs elegidos y respeta el match mínimo', async () => {
    const response = await request('/applications/prepare-batch', 'POST', { ...batch, job_ids: [jobs[2].id, jobs[3].id] });
    assert.deepEqual(response.body.prepared.map((job) => job.id), [jobs[2].id]);
    const all = await request('/jobs');
    assert.equal(all.body[1].application_status, undefined);
    assert.equal(all.body[3].application_status, undefined);
  });

  await t.test('rechaza selecciones vacías e inválidas sin ampliar la selección', async () => {
    for (const job_ids of [[], 'todos', [-1], ['1'], Array.from({ length: 26 }, (_, i) => i + 1)]) {
      const response = await request('/applications/prepare-batch', 'POST', { ...batch, job_ids });
      assert.equal(response.status, 400);
    }
  });

  await t.test('prioriza el mayor match y omite ofertas ya preparadas', async () => {
    const response = await request('/applications/prepare-batch', 'POST', { ...batch, limit: 1 });
    assert.deepEqual(response.body.prepared.map((job) => job.id), [jobs[1].id]);
  });

  await t.test('recupera el material editado, incluidos saltos de línea y textos vacíos', async () => {
    assert.equal((await request(`/jobs/${jobs[0].id}/material`)).body.material, null);
    const material = { correo: 'Hola\nTexto editado', mensaje_linkedin: '', cv: 'Mi CV', mock: true };
    const saved = await request(`/jobs/${jobs[0].id}/material`, 'PUT', material);
    assert.equal(saved.status, 200);
    const loaded = await request(`/jobs/${jobs[0].id}/material`);
    assert.deepEqual(loaded.body.material, saved.body);
    assert.equal(loaded.body.material.correo, material.correo);
    assert.ok(loaded.body.material.updated_at);
    const all = await request('/jobs');
    assert.equal(all.body.find((job) => job.id === jobs[0].id).application_status, 'ready_for_review');
    assert.equal((await request('/jobs/999/material', 'PUT', material)).status, 404);
    assert.equal((await request(`/jobs/${jobs[0].id}/material`, 'PUT', { correo: 123 })).status, 400);
    assert.equal((await request(`/jobs/${jobs[0].id}/material`, 'PUT', { ...material, cv: 'a'.repeat(50001) })).status, 400);
  });

  await t.test('marca como enviada y conserva la fecha al repetir la confirmación', async () => {
    const first = await request(`/jobs/${jobs[0].id}/apply`, 'PUT', {});
    assert.equal(first.body.aplicado, true);
    assert.equal(first.body.application_status, 'submitted');
    assert.ok(first.body.aplicado_at);
    const repeated = await request(`/jobs/${jobs[0].id}/apply`, 'PUT', {});
    assert.equal(repeated.body.aplicado_at, first.body.aplicado_at);
    assert.equal(repeated.body.application_material.cv, 'Mi CV');
    const prepared = await request('/applications/prepare-batch', 'POST', batch);
    assert.ok(prepared.body.prepared.every((job) => job.id !== jobs[0].id));
  });
});
