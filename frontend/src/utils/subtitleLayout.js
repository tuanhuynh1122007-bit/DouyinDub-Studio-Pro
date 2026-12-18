export function computeSubtitleOverlayLayout(subStyle = {}, projectHeight = 1920) {
  const ph = Math.max(16, Number(projectHeight) || 1920)
  const posX = subStyle?.pos_x ?? 0.5
  const marginV = subStyle?.margin_v ?? 140
  const subAlign = subStyle?.align || 'center'
  const hasExplicitPosY = subStyle?.pos_y !== null && subStyle?.pos_y !== undefined
  const useCustomPos = hasExplicitPosY || Math.abs(posX - 0.5) > 0.005

  const defaultPosY = Math.max(0.08, Math.min(0.95, 1.0 - marginV / ph))
  const posY = hasExplicitPosY ? subStyle.pos_y : defaultPosY
  const tx = subAlign === 'left' ? '0%' : subAlign === 'right' ? '-100%' : '-50%'

  if (!useCustomPos) {
    const bottomPct = Math.max(1, Math.min(90, (marginV / ph) * 100))
    return {
      useCustomPos: false,
      posX,
      posY,
      subAlign,
      style: {
        left: `${Number((posX * 100).toFixed(4))}%`,
        bottom: `${Number(bottomPct.toFixed(4))}%`,
        transform: `translate(${tx}, 0%)`,
        maxWidth: '90%',
        textAlign: subAlign,
      },
    }
  }

  return {
    useCustomPos: true,
    posX,
    posY,
    subAlign,
    style: {
      left: `${Number((posX * 100).toFixed(4))}%`,
      top: `${Number((posY * 100).toFixed(4))}%`,
      transform: `translate(${tx}, -50%)`,
      maxWidth: '90%',
      textAlign: subAlign,
    },
  }
}
