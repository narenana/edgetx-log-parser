/**
 * Flight-mode colours shared by the mode bar, the 2D map and the 3D globe
 * path. Two vocabularies reach these views:
 *   - EdgeTX CSV logs carry the flight controller's own short OSD text
 *     (iNAV over CRSF: ANGL, MANU, ACRO, RTH, HOLD, CRUZ, !FS!, …);
 *   - blackbox logs are labelled by blackbox-mapper (MANUAL, ANGLE,
 *     RTH, POS_HOLD, …).
 * Both spellings of a mode share a colour. Anything unlisted gets the
 * default blue.
 */
export const FM_COLORS = {
  // EdgeTX / OSD text
  ANGL: '#9ece6a',
  RTH: '#f7768e',
  WRTH: '#f7768e',
  CRUZ: '#7dcfff',
  CRSH: '#7dcfff',
  MANU: '#565f89',
  ACRO: '#ff9e64',
  HOLD: '#bb9af7',
  LOTR: '#bb9af7',
  NAVWP: '#e0af68',
  WP: '#e0af68',
  POSHOLD: '#bb9af7',
  ALTHOLD: '#ff79c6',
  AH: '#ff79c6',
  HOR: '#73daca',
  ANGH: '#9ece6a',
  TURT: '#ff9e64',
  LAND: '#f7768e',
  '!FS!': '#db4b4b',
  // blackbox-mapper labels
  MANUAL: '#565f89',
  ANGLE: '#9ece6a',
  ANGLE_HOLD: '#9ece6a',
  HORIZON: '#73daca',
  TURTLE: '#ff9e64',
  POS_HOLD: '#bb9af7',
  ALT_HOLD: '#ff79c6',
  CRUISE: '#7dcfff',
  COURSE_HOLD: '#7dcfff',
  LAUNCH: '#e0af68',
  FAILSAFE: '#db4b4b',
  EMERG_LANDING: '#db4b4b',
  FW_LANDING: '#f7768e',
  SEND_TO: '#e0af68',
}

export const DEFAULT_FM_COLOR = '#7aa2f7'

export function fmColor(mode) {
  return FM_COLORS[mode] || DEFAULT_FM_COLOR
}
