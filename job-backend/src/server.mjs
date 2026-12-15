import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadJobs, nextId, updateJobs } from './store.mjs';
import { extractJson, getModel, getOpenAIClient } from './openai.mjs';
import {
  APPLICATION_PLATFORMS,
  detectApplicationPlatform,
  prepareApplication,
  prepareApplicationsBatch
} from './application-platforms.mjs';
import { runBrowserJobSearch } from './browser-agent.mjs';
import { runBrowserApplication } from './application-agent.mjs';

export const app = express();
const browserAgentSessions = new Map();
const applicationAgentSessions = new Map();
app.use(express.json({ limit: '2mb' }));
app.use(
  cors({
    origin: ['http://localhost:4200', 'http://127.0.0.1:4200'],
    methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  })
);

function isInsufficientQuota(err) {
  const code = err?.code ?? err?.error?.code;
  return code === 'insufficient_quota';
}

function isMissingApiKey(err) {
  return String(err?.message ?? '').includes('Missing OPENAI_API_KEY');
}

function isRateLimited(err) {
  const code = err?.code ?? err?.error?.code;
  const status = Number(err?.status ?? err?.response?.status);
  return status === 429 || code === 'rate_limit_exceeded' || code === 'too_many_requests';
}

function isInvalidApiKey(err) {
  const code = err?.code ?? err?.error?.code;
  const status = Number(err?.status ?? err?.response?.status);
  return status === 401 || code === 'invalid_api_key';
}

function respondWithKnownAiError(res, err) {
  if (isMissingApiKey(err) || isInvalidApiKey(err)) {
    res.status(503).json({
      detail:
        'La clave de OpenAI falta o no es válida. Configura OPENAI_API_KEY en el backend o activa MOCK_ON_QUOTA=1 para usar el modo de demostración.'
    });
    return true;
  }
  if (isInsufficientQuota(err)) {
    res.status(503).json({
      detail:
        'La cuenta de OpenAI no tiene cuota disponible. Revisa el billing o activa MOCK_ON_QUOTA=1 para usar la demostración.'
    });
    return true;
  }
  if (isRateLimited(err)) {
    res.status(429).json({
      detail: 'OpenAI está limitando temporalmente las solicitudes. Espera un momento e inténtalo nuevamente.'
    });
    return true;
  }
  return false;
}

function cleanText(value, maxLength = 4000) {
  return String(value ?? '').trim().slice(0, maxLength);
}

function boundedNumber(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function isHttpUrl(value) {
  try {
    return ['http:', 'https:'].includes(new URL(String(value)).protocol);
  } catch {
    return false;
  }
}

function isValidEmail(value) {
  const email = cleanText(value, 320);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function formatCandidateProfile(profile) {
  if (!profile || typeof profile !== 'object') return 'Perfil no informado.';

  const rows = [
    ['Nombre', profile.fullName],
    ['Email', profile.email],
    ['Telefono', profile.phone],
    ['Ubicacion', profile.location],
    ['LinkedIn', profile.linkedin],
    ['Portafolio/GitHub', profile.portfolio],
    ['Resumen profesional', profile.summary],
    ['Cargos objetivo', profile.targetRoles],
    ['Habilidades y tecnologias', profile.skills],
    ['Experiencia', profile.experience],
    ['Educacion y certificaciones', profile.education],
    ['Idiomas', profile.languages],
    ['Archivo CV adjunto', profile.cvFileName],
    ['Texto CV base', cleanText(profile.cvText, 12000)]
  ];

  const lines = rows
    .map(([label, value]) => {
      const clean = cleanText(value, label === 'Texto CV base' ? 12000 : 4000);
      return clean ? `${label}: ${clean}` : '';
    })
    .filter(Boolean);

  return lines.length ? lines.join('\n') : 'Perfil no informado.';
}

function mockDiscoveredJobs({ query, location, technologies, limit }) {
  const q = encodeURIComponent(query);
  const loc = (location || '').trim();
  const tech = Array.isArray(technologies) ? technologies.filter(Boolean).join(', ') : '';
  const base = [
    {
      titulo: `Resultados en Get on Board: ${query}`,
      empresa: 'Get on Board',
      link: `https://www.getonbrd.com/empleos?query=${q}`,
      ubicacion: loc || 'LatAm / Remoto',
      descripcion: `Búsqueda de ofertas para “${query}”.`,
      match_score: 75,
      tecnologias: technologies ?? [],
      ia_razones: ['Fallback mock', 'Sin cuota OpenAI', 'Usa links de búsqueda']
    },
    {
      titulo: `Resultados en LinkedIn: ${query}`,
      empresa: 'LinkedIn',
      link: `https://www.linkedin.com/jobs/search/?keywords=${q}`,
      ubicacion: loc || 'Global',
      descripcion: 'Búsqueda en LinkedIn Jobs (requiere sesión en algunos casos).',
      match_score: 70,
      tecnologias: technologies ?? [],
      ia_razones: ['Fallback mock', 'Sin cuota OpenAI', 'Usa links de búsqueda']
    },
    {
      titulo: `Remote OK: ${query}`,
      empresa: 'Remote OK',
      link: `https://remoteok.com/remote-${q}-jobs`,
      ubicacion: 'Remoto',
      descripcion: 'Búsqueda en Remote OK.',
      match_score: 65,
      tecnologias: technologies ?? [],
      ia_razones: ['Fallback mock', 'Sin cuota OpenAI', 'Usa links de búsqueda']
    },
    {
      titulo: `Indeed: ${query}`,
      empresa: 'Indeed',
      link: `https://www.indeed.com/jobs?q=${q}`,
      ubicacion: loc || '—',
      descripcion: 'Búsqueda en Indeed.',
      match_score: 60,
      tecnologias: technologies ?? [],
      ia_razones: ['Fallback mock', 'Sin cuota OpenAI', 'Usa links de búsqueda']
    }
  ];

  const filled = [];
  while (filled.length < Math.max(1, limit)) filled.push(base[filled.length % base.length]);

  // Pequeña pista en descripción para el usuario
  if (tech || loc) {
    filled[0] = {
      ...filled[0],
      descripcion: `Búsqueda “${query}”${loc ? ` en ${loc}` : ''}${tech ? ` (${tech})` : ''}.`
    };
  }

  return filled.slice(0, limit);
}

function normalizeLink(link) {
  const raw = String(link ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    u.hash = '';

    // Remove common tracking params
    const tracking = new Set([
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'gclid',
      'fbclid',
      'ref',
      'source'
    ]);
    for (const key of [...u.searchParams.keys()]) {
      if (tracking.has(key.toLowerCase())) u.searchParams.delete(key);
    }

    // Normalize host casing
    u.hostname = u.hostname.toLowerCase();

    // Remove trailing slash (except root)
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);

    return u.toString();
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

function publicBrowserSession(session) {
  const {
    id,
    status,
    phase,
    message,
    progress,
    current_platform,
    found,
    imported,
    prepared,
    warnings,
    results,
    current_url,
    current_title,
    navigation_history,
    started_at,
    finished_at
  } = session;
  return {
    id,
    status,
    phase,
    message,
    progress,
    current_platform,
    found,
    imported,
    prepared,
    warnings,
    results,
    current_url,
    current_title,
    navigation_history,
    started_at,
    finished_at
  };
}

function publicApplicationSession(session) {
  const {
    id,
    job_id,
    status,
    phase,
    message,
    progress,
    fields_filled,
    current_url,
    current_title,
    navigation_history,
    started_at,
    finished_at,
    job
  } = session;
  return {
    id,
    job_id,
    status,
    phase,
    message,
    progress,
    fields_filled,
    current_url,
    current_title,
    navigation_history,
    started_at,
    finished_at,
    job
  };
}

function updateAgentSession(session, update) {
  const { navigation_event: navigationEvent, ...fields } = update ?? {};
  Object.assign(session, fields);
  if (!navigationEvent?.url) return;

  const history = Array.isArray(session.navigation_history) ? session.navigation_history : [];
  const previous = history.at(-1);
  const isSameLocation =
    previous?.url === navigationEvent.url && previous?.phase === navigationEvent.phase;

  session.navigation_history = isSameLocation
    ? [...history.slice(0, -1), navigationEvent].slice(-8)
    : [...history, navigationEvent].slice(-8);
}

function scheduleSessionCleanup(sessions, id) {
  const timer = setTimeout(() => sessions.delete(id), 60 * 60 * 1000);
  timer.unref?.();
}

const asyncRoute =
  (handler) =>
  (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };

app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'job-backend', time: new Date().toISOString() });
});

app.get('/application-platforms', (req, res) => {
  res.json({ platforms: APPLICATION_PLATFORMS });
});

app.post('/browser-agent/start', (req, res) => {
  const payload = req.body ?? {};
  const profile = payload.profile ?? {};
  const fullName = cleanText(profile.fullName, 160);
  const email = cleanText(profile.email, 320);
  const searchProfile = cleanText(profile.targetRoles, 240) || cleanText(profile.skills, 500);
  if (!fullName || !email) {
    return res.status(400).json({
      detail: 'Completa nombre y email en tu perfil antes de iniciar Yo aplico.'
    });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ detail: 'Escribe un email válido en tu perfil.' });
  }
  if (!searchProfile && !cleanText(payload.preferredTechnology, 120)) {
    return res.status(400).json({
      detail: 'Agrega cargos objetivo o habilidades en tu perfil para buscar trabajos.'
    });
  }

  const running = [...browserAgentSessions.values()].find((session) => session.status === 'running');
  if (running) {
    return res.status(409).json({
      detail: 'Ya hay una sesión de Yo aplico navegando.',
      session: publicBrowserSession(running)
    });
  }

  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const session = {
    id,
    status: 'running',
    phase: 'queued',
    message: 'Preparando el agente de navegador…',
    progress: 0,
    found: 0,
    imported: 0,
    prepared: 0,
    warnings: [],
    results: [],
    navigation_history: [],
    started_at: new Date().toISOString()
  };
  browserAgentSessions.set(id, session);
  res.status(202).json(publicBrowserSession(session));

  setImmediate(async () => {
    try {
      const search = await runBrowserJobSearch(payload, (update) =>
        updateAgentSession(session, update)
      );
      const minScore = boundedNumber(payload.min_score, 70, 0, 100);
      const { imported, prepared } = await updateJobs((jobs) => {
        const existingByLink = new Map(jobs.map((job) => [normalizeLink(job?.link), job]));
        const imported = [];
        const prepared = [];

        for (const candidate of search.jobs) {
          const normalizedLink = normalizeLink(candidate.link);
          if (!normalizedLink || !isHttpUrl(candidate.link)) continue;

          const existing = existingByLink.get(normalizedLink);
          if (existing) {
            if (
              !existing.aplicado &&
              existing.application_status !== 'ready_for_review' &&
              Number(existing.match_score ?? 0) >= minScore
            ) {
              Object.assign(existing, prepareApplication(existing));
              prepared.push(existing);
            }
            continue;
          }

          const job = {
            ...candidate,
            id: nextId(jobs),
            application_platform:
              candidate.application_platform ?? detectApplicationPlatform(candidate.link)
          };
          if (Number(job.match_score ?? 0) >= minScore) {
            Object.assign(job, prepareApplication(job));
            prepared.push(job);
          }
          jobs.push(job);
          existingByLink.set(normalizedLink, job);
          imported.push(job);
        }

        return {
          changed: imported.length > 0 || prepared.length > 0,
          result: { imported, prepared }
        };
      });
      Object.assign(session, {
        status: 'completed',
        phase: 'completed',
        message: search.jobs.length
          ? `Listo: ${imported.length} ofertas importadas y ${prepared.length} preparadas para revisar.`
          : 'La navegación terminó sin encontrar ofertas públicas nuevas.',
        progress: 100,
        found: search.jobs.length,
        imported: imported.length,
        prepared: prepared.length,
        warnings: search.warnings,
        results: imported.slice(0, 12),
        finished_at: new Date().toISOString()
      });
    } catch (error) {
      Object.assign(session, {
        status: 'failed',
        phase: 'failed',
        message: String(error?.message ?? 'No se pudo ejecutar el agente de navegador.').split('\n')[0],
        progress: 100,
        finished_at: new Date().toISOString()
      });
    }
    scheduleSessionCleanup(browserAgentSessions, id);
  });
});

app.get('/browser-agent/status/:id', (req, res) => {
  const session = browserAgentSessions.get(String(req.params.id));
  if (!session) return res.status(404).json({ detail: 'Sesión de Yo aplico no encontrada.' });
  res.json(publicBrowserSession(session));
});

app.post(
  '/applications/:id/auto-apply',
  asyncRoute(async (req, res) => {
    const jobId = Number(req.params.id);
    const profile = req.body?.profile ?? {};
    const fullName = cleanText(profile.fullName, 160);
    const email = cleanText(profile.email, 320);
    if (!fullName || !email) {
      return res.status(400).json({
        detail: 'Completa nombre y email en tu perfil antes de postular.'
      });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ detail: 'Escribe un email válido en tu perfil.' });
    }

    const jobs = await loadJobs();
    const job = jobs.find((item) => Number(item.id) === jobId);
    if (!job) return res.status(404).json({ detail: 'Job no encontrado' });
    if (job.aplicado) {
      return res.status(409).json({ detail: 'Esta oferta ya está marcada como enviada.' });
    }

    let parsedLink;
    try {
      parsedLink = new URL(String(job.link ?? ''));
    } catch {
      return res.status(400).json({ detail: 'La oferta no tiene un enlace válido.' });
    }
    if (!['http:', 'https:'].includes(parsedLink.protocol)) {
      return res.status(400).json({ detail: 'El enlace de la oferta debe usar HTTP o HTTPS.' });
    }

    const running = [...applicationAgentSessions.values()].find(
      (session) => session.status === 'running'
    );
    if (running) {
      return res.status(409).json({
        detail: 'Ya hay una postulación automática en curso.',
        session: publicApplicationSession(running)
      });
    }

    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const session = {
      id,
      job_id: jobId,
      status: 'running',
      phase: 'queued',
      message: 'Preparando la postulación automática…',
      progress: 0,
      fields_filled: 0,
      navigation_history: [],
      started_at: new Date().toISOString()
    };
    applicationAgentSessions.set(id, session);
    res.status(202).json(publicApplicationSession(session));

    setImmediate(async () => {
      try {
        const result = await runBrowserApplication(
          { job, profile },
          (update) => updateAgentSession(session, update)
        );
        if (!result.submitted) throw new Error('El portal no confirmó el envío.');

        const updatedJob = await updateJobs((jobs) => {
          const index = jobs.findIndex((item) => Number(item.id) === jobId);
          if (index === -1) throw new Error('La oferta dejó de estar disponible en la app.');

          jobs[index] = {
            ...jobs[index],
            aplicado: true,
            aplicado_at: new Date().toISOString(),
            application_status: 'submitted',
            application_mode: 'automatic'
          };
          return { result: jobs[index] };
        });

        Object.assign(session, {
          status: 'completed',
          phase: 'completed',
          message: 'Postulación enviada y confirmada por el portal.',
          progress: 100,
          fields_filled: result.fields_filled,
          job: updatedJob,
          finished_at: new Date().toISOString()
        });
      } catch (error) {
        Object.assign(session, {
          status: 'failed',
          phase: 'failed',
          message: String(error?.message ?? 'No se pudo completar la postulación.').split('\n')[0],
          progress: 100,
          finished_at: new Date().toISOString()
        });
      }
      scheduleSessionCleanup(applicationAgentSessions, id);
    });
  })
);

app.get('/application-agent/status/:id', (req, res) => {
  const session = applicationAgentSessions.get(String(req.params.id));
  if (!session) return res.status(404).json({ detail: 'Sesión de postulación no encontrada.' });
  res.json(publicApplicationSession(session));
});

app.get(
  '/jobs',
  asyncRoute(async (req, res) => {
  const jobs = await loadJobs();
  res.json(
    jobs.map((job) => ({
      ...job,
      application_platform: job.application_platform ?? detectApplicationPlatform(job?.link)
    }))
  );
  })
);

app.post(
  '/jobs',
  asyncRoute(async (req, res) => {
    const payload = req.body ?? {};
    const candidate = {
      titulo: cleanText(payload.titulo, 240),
      empresa: cleanText(payload.empresa, 240),
      descripcion: cleanText(payload.descripcion, 12_000),
      link: cleanText(payload.link, 2_000),
      ubicacion: cleanText(payload.ubicacion, 240),
      aplicado: Boolean(payload.aplicado ?? false),
      match_score: boundedNumber(payload.match_score, 0, 0, 100),
      tecnologias: Array.isArray(payload.tecnologias)
        ? payload.tecnologias.map((item) => cleanText(item, 80)).filter(Boolean).slice(0, 30)
        : [],
      ia_razones: Array.isArray(payload.ia_razones)
        ? payload.ia_razones.map((item) => cleanText(item, 400)).filter(Boolean).slice(0, 10)
        : [],
      application_platform: detectApplicationPlatform(payload.link)
    };

    if (!candidate.titulo || !candidate.empresa || !candidate.link) {
      return res.status(400).json({ detail: 'titulo, empresa y link son requeridos' });
    }
    if (!isHttpUrl(candidate.link)) {
      return res.status(400).json({ detail: 'link debe ser una URL HTTP o HTTPS válida' });
    }

    const outcome = await updateJobs((jobs) => {
      const incomingNorm = normalizeLink(candidate.link);
      const existing = jobs.find((job) => normalizeLink(job?.link) === incomingNorm);
      if (existing) return { changed: false, result: { job: existing, created: false } };

      const job = { id: nextId(jobs), ...candidate };
      jobs.push(job);
      return { result: { job, created: true } };
    });

    res.status(outcome.created ? 201 : 200).json(outcome.job);
  })
);

app.put(
  '/jobs/:id/material',
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const payload = req.body ?? {};
    const fields = ['correo', 'mensaje_linkedin', 'cv'];
    if (!Number.isSafeInteger(id) || id <= 0 || fields.some((field) =>
      typeof payload[field] !== 'string' || payload[field].length > 50000
    )) {
      return res.status(400).json({ detail: 'El material debe incluir correo, mensaje y CV de hasta 50.000 caracteres cada uno.' });
    }
    const material = {
      correo: payload.correo,
      mensaje_linkedin: payload.mensaje_linkedin,
      cv: payload.cv,
      mock: Boolean(payload.mock),
      updated_at: new Date().toISOString()
    };
    const updated = await updateJobs((jobs) => {
      const job = jobs.find((job) => Number(job.id) === id);
      if (!job) return { changed: false, result: false };
      job.application_material = material;
      if (!job.aplicado && job.application_status !== 'ready_for_review') {
        Object.assign(job, prepareApplication(job));
      }
      return { result: true };
    });
    if (!updated) return res.status(404).json({ detail: 'Oferta no encontrada.' });
    res.json(material);
  })
);

app.get(
  '/jobs/:id/material',
  asyncRoute(async (req, res) => {
    const jobs = await loadJobs();
    const job = jobs.find((job) => Number(job.id) === Number(req.params.id));
    if (!job) return res.status(404).json({ detail: 'Oferta no encontrada.' });
    res.json({ material: job.application_material ?? null });
  })
);

app.put(
  '/jobs/:id/apply',
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ detail: 'Identificador de trabajo inválido' });
    }

    const updatedJob = await updateJobs((jobs) => {
      const index = jobs.findIndex((job) => Number(job.id) === id);
      if (index === -1) return { changed: false, result: null };
      if (jobs[index].aplicado) return { changed: false, result: jobs[index] };

      jobs[index] = {
        ...jobs[index],
        aplicado: true,
        aplicado_at: new Date().toISOString(),
        application_status: 'submitted'
      };
      return { result: jobs[index] };
    });

    if (!updatedJob) return res.status(404).json({ detail: 'Job no encontrado' });
    res.json(updatedJob);
  })
);

app.post(
  '/applications/prepare-batch',
  asyncRoute(async (req, res) => {
  const payload = req.body ?? {};
  const profile = payload.profile ?? {};
  const fullName = cleanText(profile.fullName, 160);
  const email = cleanText(profile.email, 320);
  if (!fullName || !email) {
    return res.status(400).json({
      detail: 'Completa nombre y email en tu perfil antes de preparar postulaciones.'
    });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ detail: 'Escribe un email válido en tu perfil.' });
  }

  const allowedPlatforms = new Set(APPLICATION_PLATFORMS.map((platform) => platform.id));
  const requestedPlatforms = Array.isArray(payload.platforms)
    ? payload.platforms.map(String).filter((id) => allowedPlatforms.has(id))
    : [];
  if (!requestedPlatforms.length) {
    return res.status(400).json({ detail: 'Selecciona al menos una plataforma.' });
  }

  const minScore = boundedNumber(payload.min_score, 0, 0, 100);
  const maxItems = Math.round(boundedNumber(payload.limit, 10, 1, 25));
  if (payload.job_ids !== undefined && (
    !Array.isArray(payload.job_ids) ||
    payload.job_ids.length === 0 ||
    payload.job_ids.length > 25 ||
    payload.job_ids.some((id) => !Number.isSafeInteger(id) || id <= 0)
  )) {
    return res.status(400).json({ detail: 'Selecciona entre 1 y 25 ofertas con identificadores válidos.' });
  }
  const prepared = await updateJobs((jobs) => {
    const prepared = prepareApplicationsBatch(jobs, {
      platforms: requestedPlatforms,
      minScore,
      maxItems,
      jobIds: payload.job_ids
    });
    return { changed: prepared.length > 0, result: prepared };
  });
  res.json({
    prepared,
    total: prepared.length,
    mode: 'assisted',
    message: prepared.length
      ? `${prepared.length} postulaciones preparadas para revisión. El envío final se realiza en cada portal.`
      : 'No hay ofertas nuevas que cumplan los filtros seleccionados.'
  });
  })
);

app.post(
  '/generate',
  asyncRoute(async (req, res) => {
  const { job_id, profile } = req.body ?? {};
  const id = Number(job_id);
  if (!id) return res.status(400).json({ detail: 'job_id requerido' });

  const jobs = await loadJobs();
  const job = jobs.find((j) => Number(j.id) === id);
  if (!job) return res.status(404).json({ detail: 'Job no encontrado' });

  const candidateProfile = formatCandidateProfile(profile);

  const prompt = [
    'Genera una postulación profesional en español para este trabajo.',
    'Devuelve SOLO JSON con el formato:',
    '{ "correo": "...", "mensaje_linkedin": "...", "cv": "..." }',
    '',
    'Requisitos:',
    '- Usa el perfil del candidato y adapta el mensaje a la oferta.',
    '- No inventes experiencia.',
    '- Genera un CV ATS en espanol, listo para copiar.',
    '- El CV debe incluir datos personales disponibles y priorizar habilidades relevantes.',
    '',
    'Perfil del candidato:',
    candidateProfile,
    '',
    'Trabajo:',
    `Titulo: ${job.titulo}`,
    `Empresa: ${job.empresa}`,
    `Ubicacion: ${job.ubicacion}`,
    `Descripcion: ${job.descripcion}`
  ].join('\n');

  try {
    const client = getOpenAIClient();
    const model = getModel();

    const response = await client.responses.create({
      model,
      input: prompt
    });

    const data = extractJson(response.output_text);
    res.json({
      correo: String(data.correo ?? ''),
      mensaje_linkedin: String(data.mensaje_linkedin ?? ''),
      cv: String(data.cv ?? '')
    });
  } catch (err) {
    if (
      process.env.MOCK_ON_QUOTA === '1' &&
      (isInsufficientQuota(err) ||
        isMissingApiKey(err) ||
        isInvalidApiKey(err) ||
        isRateLimited(err))
    ) {
      const candidateName = cleanText(profile?.fullName) || 'Tu Nombre';
      const candidateEmail = cleanText(profile?.email);
      const candidatePhone = cleanText(profile?.phone);
      const candidateLocation = cleanText(profile?.location);
      const candidateSummary = cleanText(profile?.summary);
      const candidateSkills = cleanText(profile?.skills);
      const candidateExperience = cleanText(profile?.experience);
      const candidateEducation = cleanText(profile?.education);
      const cv = [
        candidateName.toUpperCase(),
        [candidateEmail, candidatePhone, candidateLocation].filter(Boolean).join(' | '),
        '',
        'PERFIL PROFESIONAL',
        candidateSummary || `Perfil junior orientado al cargo ${job.titulo}.`,
        '',
        'HABILIDADES',
        candidateSkills || 'Habilidades relevantes para el cargo.',
        '',
        'EXPERIENCIA / PROYECTOS',
        candidateExperience || 'Agregar proyectos, practicas o experiencia relacionada.',
        '',
        'EDUCACION',
        candidateEducation || 'Agregar educacion, cursos o certificaciones.'
      ].join('\n');

      const correo = [
        `Asunto: Postulación — ${job.titulo} (${job.empresa})`,
        '',
        `Hola equipo de ${job.empresa},`,
        '',
        `Me gustaría postular al cargo “${job.titulo}”. He revisado la descripción y creo que puedo aportar desde mi experiencia.`,
        '',
        'Quedo atento/a para coordinar una entrevista.',
        '',
        'Saludos,',
        candidateName
      ].join('\n');

      const mensaje_linkedin = `Hola ${job.empresa}, ¿cómo estás? Me interesa el rol “${job.titulo}”. ¿Podrías indicarme el mejor canal para postular? Gracias!`;

      return res.json({ correo, mensaje_linkedin, cv, mock: true });
    }
    if (respondWithKnownAiError(res, err)) return;
    throw err;
  }
  })
);

app.post(
  '/discover',
  asyncRoute(async (req, res) => {
  const { query, technologies, location, limit } = req.body ?? {};
  const q = String(query ?? '').trim();
  if (!q) return res.status(400).json({ detail: 'query requerido' });

  const tech = Array.isArray(technologies) ? technologies.map(String) : [];
  const loc = String(location ?? '').trim();
  const lim = Math.round(boundedNumber(limit, 10, 1, 50));

  const prompt = [
    'Encuentra ofertas de trabajo reales en la web usando búsqueda.',
    'Objetivo: devolver URLs (links) de postings de trabajo.',
    '',
    'Devuelve SOLO JSON válido con el formato:',
    '{ "jobs": [ { "titulo": "...", "empresa": "...", "link": "https://...", "ubicacion": "...", "descripcion": "...", "match_score": 0-100, "tecnologias": ["..."], "ia_razones": ["..."] } ] }',
    '',
    'Reglas:',
    `- Máximo ${lim} resultados.`,
    '- links deben ser URLs directas al aviso (no home genérico si es posible).',
    '- descripcion corta (1-2 frases).',
    '- match_score: qué tan bien calza con la búsqueda y tecnologías (0-100).',
    '- ia_razones: 3 bullets cortos (strings) justificando el score.',
    '',
    `Búsqueda: ${q}`,
    loc ? `Ubicación preferida: ${loc}` : '',
    tech.length ? `Tecnologías: ${tech.join(', ')}` : ''
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const client = getOpenAIClient();
    const model = getModel();

    const response = await client.responses.create({
      model,
      tools: [{ type: 'web_search' }],
      input: prompt
    });

    const data = extractJson(response.output_text);
    const jobs = Array.isArray(data.jobs) ? data.jobs : [];

    const seen = new Set();
    const unique = [];
    for (const j of jobs) {
      const link = cleanText(j.link, 2_000);
      const norm = normalizeLink(link);
      if (!norm || !isHttpUrl(link) || seen.has(norm)) continue;
      seen.add(norm);
      unique.push(j);
      if (unique.length >= lim) break;
    }

    res.json({
      jobs: unique.map((j) => ({
        titulo: cleanText(j.titulo, 240),
        empresa: cleanText(j.empresa, 240),
        link: cleanText(j.link, 2_000),
        ubicacion: cleanText(j.ubicacion, 240),
        descripcion: cleanText(j.descripcion, 12_000),
        match_score: boundedNumber(j.match_score, 0, 0, 100),
        tecnologias: Array.isArray(j.tecnologias)
          ? j.tecnologias.map((item) => cleanText(item, 80)).filter(Boolean).slice(0, 30)
          : [],
        ia_razones: Array.isArray(j.ia_razones)
          ? j.ia_razones.map((item) => cleanText(item, 400)).filter(Boolean).slice(0, 10)
          : []
      }))
    });
  } catch (err) {
    if (
      process.env.MOCK_ON_QUOTA === '1' &&
      (isInsufficientQuota(err) ||
        isMissingApiKey(err) ||
        isInvalidApiKey(err) ||
        isRateLimited(err))
    ) {
      const mock = mockDiscoveredJobs({
        query: q,
        location: loc,
        technologies: tech,
        limit: lim
      });
      const seen = new Set();
      const unique = [];
      for (const j of mock) {
        const norm = normalizeLink(j?.link);
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        unique.push(j);
        if (unique.length >= lim) break;
      }
      return res.json({
        jobs: unique,
        mock: true
      });
    }
    if (respondWithKnownAiError(res, err)) return;
    throw err;
  }
  })
);

// Error handler
app.use((err, req, res, next) => {
  const requestedStatus = Number(err?.status);
  const status = Number.isInteger(requestedStatus) && requestedStatus >= 400 && requestedStatus < 600
    ? requestedStatus
    : 500;
  if (status >= 500) console.error('[job-backend] request failed', err);
  const detail = status >= 500 ? 'Ocurrió un error interno. Intenta nuevamente.' : err?.message;
  res.status(status).json({ detail: detail || 'La solicitud no pudo completarse.' });
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8000);
  app.listen(port, () => {
    console.log(`[job-backend] listening on http://localhost:${port}`);
  });
}
