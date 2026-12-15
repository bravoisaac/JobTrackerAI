import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { JobsStore } from '../jobs.store';
import { ProfileStore } from '../../profile/profile.store';
import { Job } from '../types';
import { JobsListPageComponent } from './jobs-list.page';

describe('Selección de postulaciones', () => {
  const job = (id: number, overrides: Partial<Job> = {}): Job => ({
    id,
    titulo: 'Desarrollo',
    empresa: 'Empresa',
    descripcion: '',
    ubicacion: 'Remoto',
    link: `https://linkedin.com/jobs/view/${id}`,
    aplicado: false,
    match_score: 90,
    application_platform: 'linkedin',
    ...overrides,
  });

  it('envía solo ofertas visibles, elegidas y aptas', () => {
    localStorage.clear();
    const prepareApplications = vi.fn(() => of({ prepared: [], message: 'Listo' }));
    TestBed.configureTestingModule({
      providers: [
        { provide: JobsStore, useValue: { vm$: of({}), prepareApplications } },
        {
          provide: ProfileStore,
          useValue: {
            hasPersonalData: () => true,
            snapshot: () => ({ fullName: 'Prueba', email: 'prueba@example.com' }),
          },
        },
        { provide: MatSnackBar, useValue: { open: vi.fn() } },
        { provide: MatDialog, useValue: {} },
      ],
    });
    const page = TestBed.runInInjectionContext(() => new JobsListPageComponent());
    page.selectedIds.set(new Set([1, 2, 3, 4]));
    page.prepareSelectedApplications([
      job(1),
      job(2, { aplicado: true }),
      job(3, { match_score: 20 }),
    ]);
    expect(prepareApplications).toHaveBeenCalledWith(
      expect.objectContaining({ job_ids: [1], limit: 1 }),
    );
    page.prepareSelectedApplications([job(2, { aplicado: true })]);
    expect(prepareApplications).toHaveBeenCalledTimes(1);
    page.toggleVisible(Array.from({ length: 30 }, (_, index) => job(index + 1)));
    expect(page.selectedIds().size).toBe(25);
    TestBed.resetTestingModule();
  });
});
