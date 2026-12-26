import { mode } from './session';

void mode().then(selected => {
  if (selected === undefined) return import('../../src/content/index');
  if (selected !== 'pending') return import('./capture');
});
