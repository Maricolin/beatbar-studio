const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function isSpectrumType(type) {
  return type === "spectrum-bars" || type === "spectrum-ring";
}

export function spectrumFromPayload(payload) {
  if (
    !payload ||
    payload.version !== 1 ||
    payload.fps !== 30 ||
    payload.bands !== 64 ||
    payload.encoding !== "u8-base64" ||
    !Number.isFinite(payload.duration) ||
    payload.duration <= 0 ||
    payload.duration > 1200 ||
    !Number.isInteger(payload.frameCount) ||
    payload.frameCount !== Math.ceil(payload.duration * 30) + 1 ||
    typeof payload.data !== "string"
  ) {
    throw Error("频谱数据格式无效，请重新分析");
  }
  const size = payload.frameCount * payload.bands;
  if (payload.data.length !== Math.ceil(size / 3) * 4)
    throw Error("频谱数据长度无效，请重新分析");
  const binary = atob(payload.data);
  if (binary.length !== size) throw Error("频谱数据不完整，请重新分析");
  const values = Uint8Array.from(binary, (character) =>
    character.charCodeAt(0),
  );
  return { ...payload, data: undefined, values };
}

export function spectrumLevels(spectrum, time, count = 32, gain = 1.5) {
  count = [16, 32, 64].includes(count) ? count : 32;
  gain = Number.isFinite(gain) ? clamp(gain, 0.25, 4) : 1.5;
  const levels = new Float32Array(count);
  if (!spectrum?.values) return levels;
  const frame =
    clamp(Number.isFinite(time) ? time : 0, 0, spectrum.duration) *
    spectrum.fps;
  const first = Math.min(spectrum.frameCount - 1, Math.floor(frame));
  const next = Math.min(spectrum.frameCount - 1, first + 1);
  const mix = frame - first;
  const group = spectrum.bands / count;
  for (let index = 0; index < count; index++) {
    let maximum = 0;
    for (let band = index * group; band < (index + 1) * group; band++) {
      const a = spectrum.values[first * spectrum.bands + band];
      const b = spectrum.values[next * spectrum.bands + band];
      maximum = Math.max(maximum, a + (b - a) * mix);
    }
    levels[index] = clamp((maximum / 255) * gain, 0, 1);
  }
  return levels;
}

function spectrumColor(style, index, level) {
  if (style.colorMode === "alternate")
    return index % 2 ? style.secondaryColor : style.color;
  if (style.colorMode !== "strength" && style.colorMode !== "loudness")
    return style.color;
  const first =
    style.colorMode === "strength" ? style.secondaryColor : "#101418";
  const amount = style.colorMode === "strength" ? level : 0.2 + 0.8 * level;
  const rgb = [1, 3, 5].map((offset) =>
    Math.round(
      parseInt(first.slice(offset, offset + 2), 16) * (1 - amount) +
        parseInt(style.color.slice(offset, offset + 2), 16) * amount,
    ),
  );
  return "rgb(" + rgb.join(",") + ")";
}

export const SPECTRUM_PRESETS = Object.freeze(
  [
    {
      id: "ice",
      name: "清透冰蓝",
      note: "清亮渐变 · 轻柔光",
      style: {
        color: "#67e8f9",
        secondaryColor: "#2563eb",
        barColor: "#42566e",
        backgroundColor: "#0b1220",
        colorMode: "solid",
        spectrumFill: "gradient",
        spectrumGlow: 0.45,
        spectrumGap: 0.35,
        spectrumCap: "round",
        spectrumBaseline: true,
      },
    },
    {
      id: "amber",
      name: "落日琥珀",
      note: "暖色渐变 · 紧密圆角",
      style: {
        color: "#ffcf70",
        secondaryColor: "#e4536c",
        barColor: "#72505d",
        backgroundColor: "#1c1523",
        colorMode: "solid",
        spectrumFill: "gradient",
        spectrumGlow: 0.25,
        spectrumGap: 0.2,
        spectrumCap: "round",
        spectrumBaseline: false,
      },
    },
    {
      id: "neon",
      name: "霓虹紫",
      note: "紫青渐变 · 明亮柔光",
      style: {
        color: "#67f0c5",
        secondaryColor: "#b58cff",
        barColor: "#62557c",
        backgroundColor: "#111222",
        colorMode: "solid",
        spectrumFill: "gradient",
        spectrumGlow: 0.7,
        spectrumGap: 0.38,
        spectrumCap: "round",
        spectrumBaseline: false,
      },
    },
    {
      id: "mono",
      name: "极简白",
      note: "纯色方角 · 清晰留白",
      style: {
        color: "#f1f5f9",
        secondaryColor: "#94a3b8",
        barColor: "#475569",
        backgroundColor: "#111827",
        colorMode: "solid",
        spectrumFill: "solid",
        spectrumGlow: 0,
        spectrumGap: 0.5,
        spectrumCap: "square",
        spectrumBaseline: true,
      },
    },
  ].map((preset) =>
    Object.freeze({ ...preset, style: Object.freeze(preset.style) }),
  ),
);

export function applySpectrumPreset(style, id) {
  const preset = SPECTRUM_PRESETS.find((item) => item.id === id);
  return preset ? { ...style, ...preset.style } : { ...style };
}

const spectrumSurfaces = new WeakMap();
function spectrumSurface(ctx, width, height) {
  let surface = spectrumSurfaces.get(ctx);
  if (!surface) {
    const canvas =
      typeof OffscreenCanvas === "function"
        ? new OffscreenCanvas(width, height)
        : ctx.canvas?.ownerDocument?.createElement("canvas");
    if (!canvas) return null;
    const context = canvas.getContext("2d");
    if (!context) return null;
    surface = { canvas, context };
    spectrumSurfaces.set(ctx, surface);
  }
  if (surface.canvas.width !== width) surface.canvas.width = width;
  if (surface.canvas.height !== height) surface.canvas.height = height;
  surface.context.clearRect(0, 0, width, height);
  return surface;
}

export function drawSpectrum(ctx, width, height, time, style, spectrum) {
  const levels = spectrumLevels(
    spectrum,
    time,
    style.spectrumBands,
    style.spectrumGain,
  );
  const short = Math.min(width, height);
  const scale = clamp(style.spectrumScale ?? 0.6, 0.1, 0.9);
  const gap = clamp(style.spectrumGap ?? 0.3, 0, 0.75);
  const glow = clamp(style.spectrumGlow ?? 0, 0, 1);
  const blur = Math.max(0.5, short * 0.018) * glow;
  const margin = Math.max(2, short * 0.04, blur * 3 + 2);
  const ring = style.trackType === "spectrum-ring";
  const radius = short * 0.18;
  const reach = short * scale * 0.25;
  const lineWidth = Math.max(
    1,
    (((Math.PI * 2 * radius) / levels.length) * 0.5 * (1 - gap)) / 0.7,
  );
  const half = Math.min(short * scale * 0.5, Math.max(1, height / 2 - margin));
  const extent = ring ? radius + reach + lineWidth / 2 + 1 : half;
  const cx = width / 2;
  const cy = clamp(
    height * style.position,
    margin + extent,
    height - margin - extent,
  );
  const barWidth = Math.min(
    width * style.barWidth,
    Math.max(1, width - 2 * margin),
  );
  const left = (width - barWidth) / 2;
  const cell = barWidth / levels.length;
  const column = cell * (1 - gap);
  const rotation =
    (clamp(style.spectrumRotation ?? 0, -180, 180) * Math.PI) / 180;
  const rounded = style.spectrumCap !== "square";
  function drawEnergy(target, forcedColor) {
    target.save();
    let fill = forcedColor;
    if (!fill && style.spectrumFill === "gradient") {
      if (ring) {
        fill = target.createRadialGradient(
          cx,
          cy,
          radius,
          cx,
          cy,
          radius + reach,
        );
        fill.addColorStop(0, style.secondaryColor);
        fill.addColorStop(1, style.color);
      } else {
        fill = target.createLinearGradient(0, cy - half, 0, cy + half);
        fill.addColorStop(0, style.color);
        fill.addColorStop(0.5, style.secondaryColor);
        fill.addColorStop(1, style.color);
      }
    }
    target.lineCap = rounded ? "round" : "butt";
    target.lineWidth = lineWidth;
    levels.forEach((level, index) => {
      if (level <= 0) return;
      const color = fill || spectrumColor(style, index, level);
      if (ring) {
        const angle =
          -Math.PI / 2 + rotation + (index * Math.PI * 2) / levels.length;
        const cosine = Math.cos(angle),
          sine = Math.sin(angle);
        target.strokeStyle = color;
        target.beginPath();
        target.moveTo(cx + cosine * radius, cy + sine * radius);
        target.lineTo(
          cx + cosine * (radius + level * reach),
          cy + sine * (radius + level * reach),
        );
        target.stroke();
      } else {
        const length = level * half;
        target.fillStyle = color;
        target.beginPath();
        target.roundRect(
          left + index * cell + (cell * gap) / 2,
          cy - length,
          column,
          length * 2,
          rounded ? Math.min(column / 2, 3, length) : 0,
        );
        target.fill();
      }
    });
    target.restore();
  }
  ctx.save();
  const surface =
    glow > 0 && levels.some((level) => level > 0)
      ? spectrumSurface(ctx, width, height)
      : null;
  if (surface) {
    drawEnergy(surface.context, style.color);
    ctx.save();
    ctx.filter = "blur(" + blur + "px)";
    ctx.globalAlpha = glow * 0.9;
    ctx.drawImage(surface.canvas, 0, 0);
    ctx.restore();
  }
  if (style.spectrumBaseline !== false) {
    if (ring) {
      ctx.strokeStyle = style.barColor;
      ctx.lineWidth = Math.max(1, short * 0.004);
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.fillStyle = style.barColor;
      ctx.fillRect(left, cy, barWidth, 1);
    }
  }
  if (surface) {
    surface.context.clearRect(0, 0, width, height);
    drawEnergy(surface.context);
    ctx.drawImage(surface.canvas, 0, 0);
  } else drawEnergy(ctx);
  ctx.restore();
}

export function createSpectrumLoader({
  request,
  onChange = () => {},
  schedule = setTimeout,
  unschedule = clearTimeout,
  interval = 300,
}) {
  let media = null,
    generation = 0,
    timer = null,
    jobId = null;
  let state = {
    status: "idle",
    spectrum: null,
    progress: 0,
    message: "选择音频或带音轨的视频，自动生成频谱。",
  };
  const publish = (next) => {
    state = { ...state, ...next };
    onChange(state);
  };
  const cancelJob = (id) => {
    if (id)
      Promise.resolve()
        .then(() =>
          request("/api/jobs/" + encodeURIComponent(id) + "/cancel", {}),
        )
        .catch(() => {});
  };
  function invalidate() {
    generation++;
    if (timer !== null) unschedule(timer);
    timer = null;
    cancelJob(jobId);
    jobId = null;
  }
  function setMedia(next) {
    if (media?.id === next?.id) return;
    invalidate();
    media = next;
    publish({
      status: "idle",
      spectrum: null,
      progress: 0,
      message: next
        ? "选择频谱后将自动分析音轨，无需先识别拍点。"
        : "请先导入音频或带音轨的视频。",
    });
  }
  async function load(next = media, force = false) {
    setMedia(next);
    if (
      !media ||
      (!force && ["loading", "ready", "unsupported"].includes(state.status))
    )
      return;
    if (!media.hasAudio) {
      publish({
        status: "unsupported",
        spectrum: null,
        message: "当前视频没有音轨，请更换为带音轨的视频或音频。",
      });
      return;
    }
    invalidate();
    const version = generation;
    const selected = media.id;
    publish({
      status: "loading",
      spectrum: null,
      progress: 0,
      message: "正在分析音轨频谱…",
    });
    const current = () => version === generation && media?.id === selected;
    const fail = (error) => {
      if (current()) {
        jobId = null;
        publish({
          status: "error",
          spectrum: null,
          message: "频谱分析失败：" + error.message,
        });
      }
    };
    async function poll() {
      try {
        const job = await request("/api/jobs/" + encodeURIComponent(jobId));
        if (!current()) return;
        if (job.status === "done") {
          const spectrum = spectrumFromPayload(job.result);
          if (Math.abs(spectrum.duration - media.duration) > 0.05)
            throw Error("频谱与当前素材时长不一致");
          jobId = null;
          publish({
            status: "ready",
            spectrum,
            progress: 100,
            message: "频谱已就绪 · 随播放和拖动时间轴同步 · 无需拍点",
          });
        } else if (["error", "cancelled"].includes(job.status)) {
          throw Error(job.error || job.message || "任务已取消");
        } else {
          publish({
            progress: clamp(Number(job.progress) || 0, 0, 100),
            message: job.message || "正在分析音轨频谱…",
          });
          timer = schedule(poll, interval);
        }
      } catch (error) {
        fail(error);
      }
    }
    try {
      const started = await request("/api/spectrum", { mediaId: selected });
      if (!started?.id) throw Error("服务未返回频谱任务编号");
      if (!current()) {
        cancelJob(started.id);
        return;
      }
      jobId = started.id;
      await poll();
    } catch (error) {
      fail(error);
    }
  }
  function cancel(userInitiated = false) {
    if (state.status !== "loading") return;
    invalidate();
    publish({
      status: userInitiated ? "error" : "idle",
      spectrum: null,
      message: userInitiated
        ? "频谱分析已取消，可点击重试。"
        : "已暂停分析，切回频谱时继续。",
    });
  }
  return { getState: () => state, setMedia, load, cancel };
}
