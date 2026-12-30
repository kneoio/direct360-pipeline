// Which hardware encoder this computer's card has (D360_CARD: nvenc, amf or qsv). The cloud's GPU workers are
// NVIDIA and set nothing; the Helper Agent sets it after worker/cardcheck.js has tried the card.

export const CARDS = Object.freeze({
  nvenc: { vendor: 'NVIDIA', hwaccel: 'cuda' },
  amf: { vendor: 'AMD', hwaccel: 'auto' },
  qsv: { vendor: 'Intel', hwaccel: 'auto' },
});

export function cardName(env = process.env) {
  const name = env.D360_CARD || 'nvenc';
  if (!Object.hasOwn(CARDS, name)) throw new Error(`D360_CARD must be one of ${Object.keys(CARDS).join(', ')}, got ${JSON.stringify(name)}`);
  return name;
}

/** Constant quality `q` as `card`'s encoder of `codec` (h264 or hevc) takes it, without B-frames. */
export function cardCodecArgs(card, codec, q) {
  const level = String(q);
  if (card === 'amf') return ['-c:v', `${codec}_amf`, '-quality', 'quality', '-rc', 'cqp', '-qp_i', level, '-qp_p', level, '-bf', '0'];
  if (card === 'qsv') return ['-c:v', `${codec}_qsv`, '-preset', 'slow', '-global_quality', level, '-bf', '0', '-forced_idr', '1'];
  return ['-c:v', `${codec}_nvenc`, '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', level, '-b:v', '0', '-bf', '0', '-forced-idr', '1', '-no-scenecut', '1'];
}
