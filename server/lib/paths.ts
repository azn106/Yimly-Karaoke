import path from 'path';
import { isPreviewMode, previewDataDir } from './preview-mode.js';

export function resolveDataDir(): string {
  if (isPreviewMode && previewDataDir) {
    return previewDataDir;
  }
  const envDataDir = process.env.DATA_DIR;
  if (envDataDir && envDataDir.trim().length > 0) {
    return path.resolve(envDataDir.trim());
  }
  return path.resolve(process.cwd(), 'data');
}

export function resolveModelsDir(): string {
  const envModelsDir = process.env.MODELS_DIR;
  if (envModelsDir && envModelsDir.trim().length > 0) {
    return path.resolve(envModelsDir.trim());
  }
  return path.join(resolveDataDir(), 'models');
}

export function resolveTmpDownloadsDir(): string {
  return path.join(resolveDataDir(), 'tmp_downloads');
}
