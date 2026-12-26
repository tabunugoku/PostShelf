import { beforeEach, describe } from 'vitest';
import { browserLibrary } from '../src/shared/browserLibrary';
import { changeArchiveOf } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { libraryContract } from './library-contract';

describe('ブラウザ内の保存先', () => {
  beforeEach(() => {
    installChromeMock();
  });
  libraryContract(browserLibrary, (account, tweet) => changeArchiveOf(account, [tweet], true));
});
