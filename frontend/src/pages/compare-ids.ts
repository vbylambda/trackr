/** An album is identified by artist and name; a tab never appears in either. */
const SEP = "\t";
export const albumId = (artist: string, album: string) => `${artist}${SEP}${album}`;
export function parseAlbumId(id: string): { artistName: string; name: string } {
  const i = id.indexOf(SEP);
  return { artistName: id.slice(0, Math.max(0, i)), name: id.slice(i + 1) };
}
