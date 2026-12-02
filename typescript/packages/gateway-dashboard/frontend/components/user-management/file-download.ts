// Saving a file the gateway renders (a Spend report CSV, a policy file) under
// the name it gives. It rides the page's session like any read; the file
// never touches storage.

import { useCallback } from 'react';
import type { RequestSpec } from '../../../src/client.js';
import { dispositionFilename } from '../../../src/user-management/shared.js';
import { saveBlob } from '../common.js';
import { controlRefusal, useGateway } from '../gateway.js';

/** A refused download, in the words any refused request gets (`controlRefusal`); an unreadable body reads as none. */
async function refusedWithMessage(response: Response): Promise<Error> {
  return controlRefusal(response.status, await response.text().catch(() => ''));
}

/**
 * Fetch `spec` and save its body under the `Content-Disposition` name, or
 * `fallbackName`. A reply that is not 2xx throws what `refused` makes of it;
 * pass a function that keeps its identity across renders.
 */
export function useFileDownload(refused: (response: Response) => Promise<Error> = refusedWithMessage): (spec: RequestSpec, fallbackName: string) => Promise<void> {
  const { send } = useGateway();
  return useCallback(
    async (spec: RequestSpec, fallbackName: string) => {
      const response = await send(spec);
      if (!response.ok) throw await refused(response);
      saveBlob(await response.blob(), dispositionFilename(response.headers.get('content-disposition')) ?? fallbackName);
    },
    [send, refused],
  );
}
