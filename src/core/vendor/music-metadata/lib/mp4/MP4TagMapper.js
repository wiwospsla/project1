import { CaseInsensitiveTagMap } from '../common/CaseInsensitiveTagMap.js';
import { iTunesPrefix, textAtoms } from './MP4TextAtoms.js';
/**
 * Ref: https://github.com/sergiomb2/libmp4v2/wiki/iTunesMetadata
 */
const mp4TagMap = {
    'mdta:title': 'title',
    'mdta:album': 'album',
    'mdta:artist': 'artist',
    'mdta:album_artist': 'albumArtist',
    'mdta:albumartist': 'albumArtist',
    'mdta:composer': 'composers',
    'mdta:date': 'date',
    'mdta:comment': 'comments',
    'mdta:description': 'description',
    'mdta:synopsis': 'longDescription',
    'mdta:genre': 'genres',
    'mdta:track': 'trackNumber',
    'mdta:disc': 'discNumber',
    'mdta:publisher': 'labels',
    'mdta:subtitle': 'subtitles',
    'mdta:language': 'language',
    'mdta:copyright': 'copyright',
    'mdta:encoder': 'encodedBy',
    'mdta:asin': 'asin',
    'mdta:com.apple.quicktime.title': 'title',
    'mdta:com.apple.quicktime.album': 'album',
    'mdta:com.apple.quicktime.artist': 'artist',
    'mdta:com.apple.quicktime.creationdate': 'date',
    'mdta:com.apple.quicktime.comment': 'comments',
    'mdta:com.apple.quicktime.description': 'description',
    'mdta:com.apple.quicktime.genre': 'genres',
    'mdta:com.apple.quicktime.copyright': 'copyright',
    [`${iTunesPrefix}Movement Name`]: 'movement',
    [`${iTunesPrefix}Movement`]: 'movementNumber',
    [`${iTunesPrefix}Movement Total`]: 'movementTotal',
    ...textAtoms,
    /**
     * ToDo: Album artist seems to be stored here while Picard documentation says: aART
     */
    [`${iTunesPrefix}Band`]: 'albumArtist',
    '©com': 'comments',
    trkn: 'trackNumber',
    disk: 'discNumber',
    covr: 'picture',
    '©lyr': 'lyrics',
    cpil: 'compilation',
    tmpo: 'bpm',
    tvsn: 'tvSeason',
    tves: 'tvEpisode',
    pcst: 'podcast',
    '©cpy': 'copyright',
    '©swr': 'encodedBy',
    pgap: 'gapless',
    [`${iTunesPrefix}NOTES`]: 'comments',
    // Additional mappings:
    gnre: 'genres', // ToDo: check mapping
    [`${iTunesPrefix}ALBUMARTISTSORT`]: 'albumArtistSort',
    '©mvi': 'movementNumber',
    '©mvc': 'movementTotal',
    hdvd: 'hdVideo',
    shwm: 'showMovement',
    stik: 'stik',
    rate: 'rating'
};
export const tagType = 'iTunes';
export class MP4TagMapper extends CaseInsensitiveTagMap {
    constructor() {
        super([tagType], mp4TagMap);
    }
    /** A value of an unknown type is binary: it can't be mapped to a common tag */
    mapGenericTag(tag, warnings) {
        return tag.value instanceof Uint8Array ? null : super.mapGenericTag(tag, warnings);
    }
    postMap(tag, _warnings) {
        if (tag.id.toUpperCase() === '----:COM.APPLE.ITUNES:FINGERPRINT' &&
            typeof tag.value === 'string' &&
            tag.value.startsWith('MusicMagic Fingerprint')) {
            tag.value = tag.value.slice('MusicMagic Fingerprint'.length).trimStart();
        }
        switch (tag.id) {
            case 'rate':
                tag.value = {
                    source: undefined,
                    rating: Number.parseFloat(tag.value) / 100
                };
                break;
        }
    }
}
