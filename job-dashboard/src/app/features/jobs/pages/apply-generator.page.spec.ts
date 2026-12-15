import { TestBed } from '@angular/core/testing';
import { Clipboard } from '@angular/cdk/clipboard';
import { MatSnackBar } from '@angular/material/snack-bar';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { vi } from 'vitest';
import { JobService } from '../job.service';
import { JobsStore } from '../jobs.store';
import { ApplyGeneratorPageComponent } from './apply-generator.page';

describe('Material de postulación', () => {
  const material = {
    correo: 'Correo editado',
    mensaje_linkedin: 'Mi mensaje',
    cv: 'Mi CV',
    mock: false,
  };
  let service: {
    getMaterial: ReturnType<typeof vi.fn>;
    generate: ReturnType<typeof vi.fn>;
    saveMaterial: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    service = {
      getMaterial: vi.fn(() => of({ material })),
      generate: vi.fn(() => of({ ...material, correo: 'Generado' })),
      saveMaterial: vi.fn((_id, payload) => of(payload)),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: JobService, useValue: service },
        { provide: JobsStore, useValue: { ensureLoaded: vi.fn(), loadJobs: vi.fn(), jobs$: of([]) } },
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: '7' })) } },
        { provide: MatSnackBar, useValue: { open: vi.fn() } },
        { provide: Clipboard, useValue: { copy: vi.fn() } },
      ],
    });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  function createPage() {
    const page = TestBed.runInInjectionContext(() => new ApplyGeneratorPageComponent());
    page.vm$.subscribe();
    return page;
  }

  it('recupera las ediciones guardadas sin volver a generar con IA', () => {
    const page = createPage();
    expect(page.correoControl.value).toBe('Correo editado');
    expect(service.generate).not.toHaveBeenCalled();
    expect(service.saveMaterial).not.toHaveBeenCalled();
  });

  it('genera y guarda el primer borrador', () => {
    service.getMaterial.mockReturnValue(of({ material: null }));
    const page = createPage();
    expect(service.generate).toHaveBeenCalledTimes(1);
    expect(service.saveMaterial).toHaveBeenCalledWith(7, { ...material, correo: 'Generado' });
    expect(page.correoControl.value).toBe('Generado');
  });

  it('guarda la última edición y vacía el guardado pendiente al salir', () => {
    const page = createPage();
    page.correoControl.setValue('Primera edición');
    page.correoControl.setValue('Última edición');
    expect(page.saveState()).toBe('saving');
    vi.advanceTimersByTime(400);
    expect(service.saveMaterial).toHaveBeenLastCalledWith(7, {
      ...material,
      correo: 'Última edición',
    });
    expect(page.saveState()).toBe('saved');
    page.cvControl.setValue('CV revisado');
    TestBed.resetTestingModule();
    expect(service.saveMaterial).toHaveBeenLastCalledWith(7, {
      ...material,
      correo: 'Última edición',
      cv: 'CV revisado',
    });
  });

  it('permite reintentar un guardado fallido sin perder los textos', () => {
    const page = createPage();
    service.saveMaterial.mockReturnValueOnce(throwError(() => new Error('Sin conexión')));
    page.correoControl.setValue('Texto que debo conservar');
    vi.advanceTimersByTime(400);
    expect(page.saveState()).toBe('error');
    expect(page.correoControl.value).toBe('Texto que debo conservar');
    page.saveNow();
    vi.advanceTimersByTime(400);
    expect(page.saveState()).toBe('saved');
    expect(service.saveMaterial).toHaveBeenLastCalledWith(7, { ...material, correo: 'Texto que debo conservar' });
  });

  it('espera a guardar la edición más reciente antes de indicar que está guardada', () => {
    const page = createPage();
    const pending = new Subject<typeof material>();
    service.saveMaterial.mockReturnValueOnce(pending);
    page.correoControl.setValue('Primera');
    vi.advanceTimersByTime(400);
    page.correoControl.setValue('Segunda');
    vi.advanceTimersByTime(400);
    pending.next(material);
    expect(page.saveState()).toBe('saving');
    pending.complete();
    expect(page.saveState()).toBe('saved');
    expect(service.saveMaterial).toHaveBeenLastCalledWith(7, { ...material, correo: 'Segunda' });
  });
});
