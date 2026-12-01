import path from 'path';
import { isPreviewMode, previewDataDir } from './preview-mode.js';

export function resolveDataDir(): string {
  if (isPreviewMode && previewDataDir) {
    return previewDataDir;
  }
  return process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.resolve(process.cwd(), 'data');
}

export function resolveTmpDownloadsDir(): string {
  return path.join(resolveDataDir(), 'tmp_downloads');
}

export function resolveModelsDir(): string {
  return path.join(resolveDataDir(), 'models');
}
