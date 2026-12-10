import type {Transaction} from '../../database/transaction.ts';
import {lockArtist as lockArtistRow} from './artists.repository.ts';

/** Lock an artist before checking status or confirmed commitments inside a transaction. */
export function lockArtist(tx:Transaction,id:number) {
  return lockArtistRow(tx,id);
}
