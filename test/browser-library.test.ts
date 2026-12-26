import { beforeEach, describe } from 'vitest';
import { browserLibrary } from '../src/shared/browserLibrary';
import { installChromeMock } from './chrome-mock';
import { libraryContract } from './library-contract';

describe('ブラウザ内の保存先', () => {
  beforeEach(() => {
    installChromeMock();
  });
  libraryContract(browserLibrary);
});
