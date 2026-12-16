(function () {
  'use strict';

  const DEG = Math.PI / 180;
  const RAD = 180 / Math.PI;
  const HALF_FOV_DEG = 27.2; // 35mm full-frame horizontal half-FOV (~54.4 deg)
  const CARDINALS = [
    'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
    'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
  ];

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function normAngle(deg) {
    const out = ((deg % 360) + 360) % 360;
    return out === 360 ? 0 : out;
  }

  function round1(value) {
    const out = Math.round(value * 10) / 10;
    return out === 0 ? 0 : out;
  }

  function compassLabel(azimuth) {
    return CARDINALS[Math.round(normAngle(azimuth) / 22.5) % 16];
  }

  function phaseLabel(elevation) {
    if (elevation < -12) return 'Astronomical twilight';
    if (elevation < -6) return 'Nautical twilight';
    if (elevation < -0.833) return 'Civil twilight';
    if (elevation < 0.5) return 'Horizon';
    if (elevation < 6) return 'Golden hour';
    if (elevation < 15) return 'Low sun';
    return 'Daylight';
  }

  function cameraRelation(sunAzimuth, sunElevation, cameraFacing) {
    if (sunElevation < -0.833) return 'Below horizon';
    const delta = ((sunAzimuth - cameraFacing + 540) % 360) - 180;
    const absDelta = Math.abs(delta);
    if (absDelta <= HALF_FOV_DEG) {
      if (absDelta < 6) return 'In frame (centered)';
      return delta < 0 ? 'In frame (left)' : 'In frame (right)';
    }
    if (absDelta <= 90) {
      return `${Math.round(absDelta)}° ${delta < 0 ? 'left' : 'right'} of view`;
    }
    return 'Behind camera (front-lit)';
  }

  function solarPosition(ms, latitude, longitude) {
    // NOAA solar position equations matching astral's apparent elevation + azimuth.
    const jd = ms / 86400000 + 2440587.5;
    const jc = (jd - 2451545.0) / 36525.0;
    const geomMeanLong = normAngle(280.46646 + jc * (36000.76983 + jc * 0.0003032));
    const geomMeanAnom = 357.52911 + jc * (35999.05029 - 0.0001537 * jc);
    const eccent = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc);
    const anomRad = geomMeanAnom * DEG;
    const eqCenter =
      Math.sin(anomRad) * (1.914602 - jc * (0.004817 + 0.000014 * jc)) +
      Math.sin(2 * anomRad) * (0.019993 - 0.000101 * jc) +
      Math.sin(3 * anomRad) * 0.000289;
    const trueLong = geomMeanLong + eqCenter;
    const omega = (125.04 - 1934.136 * jc) * DEG;
    const appLong = trueLong - 0.00569 - 0.00478 * Math.sin(omega);
    const meanObliq =
      23 + (26 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60) / 60;
    const obliqCorr = meanObliq + 0.00256 * Math.cos(omega);
    const declRad = Math.asin(Math.sin(obliqCorr * DEG) * Math.sin(appLong * DEG));
    const varY = Math.tan((obliqCorr / 2) * DEG) ** 2;
    const l0Rad = geomMeanLong * DEG;
    const eqTime =
      4 *
      RAD *
      (varY * Math.sin(2 * l0Rad) -
        2 * eccent * Math.sin(anomRad) +
        4 * eccent * varY * Math.sin(anomRad) * Math.cos(2 * l0Rad) -
        0.5 * varY * varY * Math.sin(4 * l0Rad) -
        1.25 * eccent * eccent * Math.sin(2 * anomRad));

    const utcDate = new Date(ms);
    const utcMinutes =
      utcDate.getUTCHours() * 60 +
      utcDate.getUTCMinutes() +
      utcDate.getUTCSeconds() / 60 +
      utcDate.getUTCMilliseconds() / 60000;
    const trueSolarTime = ((utcMinutes + eqTime + 4 * longitude) % 1440 + 1440) % 1440;
    const hourAngle = trueSolarTime / 4 < 0 ? trueSolarTime / 4 + 180 : trueSolarTime / 4 - 180;
    const latRad = latitude * DEG;
    const haRad = hourAngle * DEG;
    const cosZenith = clamp(
      Math.sin(latRad) * Math.sin(declRad) +
        Math.cos(latRad) * Math.cos(declRad) * Math.cos(haRad),
      -1,
      1,
    );
    const zenithRad = Math.acos(cosZenith);
    const zenithDeg = zenithRad * RAD;
    const rawElev = 90 - zenithDeg;

    let refraction = 0;
    if (rawElev > 85) {
      refraction = 0;
    } else if (rawElev > 5) {
      const te = Math.tan(rawElev * DEG);
      refraction = (58.1 / te - 0.07 / te ** 3 + 0.000086 / te ** 5) / 3600;
    } else if (rawElev > -0.575) {
      refraction =
        (1735 + rawElev * (-518.2 + rawElev * (103.4 + rawElev * (-12.79 + rawElev * 0.711)))) /
        3600;
    } else {
      refraction = -20.774 / Math.tan(rawElev * DEG) / 3600;
    }
    const elevation = rawElev + refraction;

    const denom = Math.cos(latRad) * Math.sin(zenithRad);
    let azimuth;
    if (Math.abs(denom) < 1e-9) {
      azimuth = latitude >= 0 ? 180 : 0;
    } else {
      const cosAz = clamp(
        (Math.sin(latRad) * cosZenith - Math.sin(declRad)) / denom,
        -1,
        1,
      );
      const azDeg = Math.acos(cosAz) * RAD;
      azimuth = hourAngle > 0 ? normAngle(azDeg + 180) : normAngle(540 - azDeg);
    }
    return { elevation, azimuth };
  }

  function solarNoonMs(year, month, day, longitude) {
    // Approximate local solar noon in UTC, refined with one pass of max elevation search.
    const approxUtc = Date.UTC(year, month - 1, day, 12, 0, 0) - (longitude / 15) * 3600000;
    let bestMs = approxUtc;
    let bestEl = -Infinity;
    for (let offset = -36; offset <= 36; offset += 1) {
      const t = approxUtc + offset * 60000;
      const el = solarPosition(t, 0, longitude).elevation;
      if (el > bestEl) {
        bestEl = el;
        bestMs = t;
      }
    }
    return bestMs;
  }

  function computeDayArc(dateStr, latitude, longitude, steps = 96) {
    const [year, month, day] = dateStr.split('-').map(Number);
    const noonMs = solarNoonMs(year, month, day, longitude);
    const startMs = noonMs - 12 * 3600000;
    const spanMs = 24 * 3600000;
    const all = [];
    let noonPoint = null;
    let minPoint = null;

    for (let i = 0; i <= steps; i += 1) {
      const ms = startMs + (spanMs * i) / steps;
      const pos = solarPosition(ms, latitude, longitude);
      const point = {
        ms,
        elevation: pos.elevation,
        azimuth: pos.azimuth,
        direction: ms <= noonMs ? 'rising' : 'setting',
      };
      all.push(point);
      if (!noonPoint || point.elevation > noonPoint.elevation) noonPoint = point;
      if (!minPoint || point.elevation < minPoint.elevation) minPoint = point;
    }

    // Refine true peak elevation around the discrete maximum.
    let peakMs = noonPoint.ms;
    let peakEl = noonPoint.elevation;
    const stepMs = spanMs / steps;
    for (let t = noonPoint.ms - stepMs; t <= noonPoint.ms + stepMs; t += 60000) {
      const pos = solarPosition(t, latitude, longitude);
      if (pos.elevation > peakEl) {
        peakEl = pos.elevation;
        peakMs = t;
      }
    }
    const peakPos = solarPosition(peakMs, latitude, longitude);
    noonPoint = { ms: peakMs, elevation: peakPos.elevation, azimuth: peakPos.azimuth, direction: 'rising' };
    for (const point of all) {
      point.direction = point.ms <= peakMs ? 'rising' : 'setting';
    }

    const risingHorizon = findElevationTime(all, peakMs, -0.833, 'rising', latitude, longitude);
    const settingHorizon = findElevationTime(all, peakMs, -0.833, 'setting', latitude, longitude);
    return {
      dateStr,
      points: all,
      noon: noonPoint,
      minElevation: minPoint.elevation,
      sunrise: risingHorizon,
      sunset: settingHorizon,
    };
  }

  function findElevationTime(points, peakMs, targetElevation, direction, latitude, longitude) {
    const subset = points.filter((p) => (direction === 'rising' ? p.ms <= peakMs : p.ms >= peakMs));
    for (let i = 0; i < subset.length - 1; i += 1) {
      const a = subset[i];
      const b = subset[i + 1];
      const crossed =
        direction === 'rising'
          ? a.elevation <= targetElevation && b.elevation >= targetElevation
          : a.elevation >= targetElevation && b.elevation <= targetElevation;
      if (!crossed) continue;
      let lo = a.ms;
      let hi = b.ms;
      for (let iter = 0; iter < 18; iter += 1) {
        const mid = (lo + hi) / 2;
        const el = solarPosition(mid, latitude, longitude).elevation;
        if (direction === 'rising') {
          if (el < targetElevation) lo = mid;
          else hi = mid;
        } else {
          if (el > targetElevation) lo = mid;
          else hi = mid;
        }
      }
      const ms = Math.round((lo + hi) / 2);
      const pos = solarPosition(ms, latitude, longitude);
      return { ms, elevation: pos.elevation, azimuth: pos.azimuth, direction };
    }
    return null;
  }

  function dayOfYearToDateStr(year, dayOfYear) {
    const d = new Date(Date.UTC(year, 0, 1 + dayOfYear));
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function dateStrToDayOfYear(dateStr) {
    const [year, month, day] = dateStr.split('-').map(Number);
    const start = Date.UTC(year, 0, 1);
    const current = Date.UTC(year, month - 1, day);
    return Math.round((current - start) / 86400000);
  }

  function skyPoint(elDeg, azDeg, radius = 1) {
    const el = elDeg * DEG;
    const az = azDeg * DEG;
    return [
      radius * Math.cos(el) * Math.sin(az),
      radius * Math.sin(el),
      -radius * Math.cos(el) * Math.cos(az),
    ];
  }

  function createSunPicker(elements, callbacks) {
    const canvas = elements.canvas;
    const ctx = canvas.getContext('2d');
    const reducedMotion = () =>
      Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    const state = {
      latitude: 40.0,
      longitude: 0.0,
      timezone: 'UTC',
      facing: 90,
      dateStr: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      baseDateStr: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      elevation: 5.0,
      direction: 'rising',
      savedSunRules: [],
      // 3D camera orbit (degrees) — WNW view shows East camera FOV + full S sky curvature
      camAz: 292,
      camPitch: 26,
      targetCamAz: 292,
      targetCamPitch: 26,
      viewMode: 'orbit',
      // Interaction / animation
      dragMode: null, // 'sun' | 'orbit' | null
      lastPointer: null,
      hoveringSun: false,
      animMode: null, // 'day' | 'year' | null
      animDayProgress: 0,
      animYearDay: 0,
      lastFrameTime: 0,
      rafId: 0,
      // Cached geometry
      cacheKey: '',
      activeArc: null,
      juneArc: null,
      decArc: null,
      sunScreen: null,
      arcScreen: [],
    };

    function formatLocalTime(ms) {
      if (ms == null) return 'Not reached';
      try {
        return new Intl.DateTimeFormat(undefined, {
          timeZone: state.timezone,
          hour: 'numeric',
          minute: '2-digit',
        }).format(new Date(ms));
      } catch {
        return new Intl.DateTimeFormat(undefined, {
          timeZone: 'UTC',
          hour: 'numeric',
          minute: '2-digit',
        }).format(new Date(ms));
      }
    }

    function formatShortDate(dateStr) {
      return new Intl.DateTimeFormat(undefined, {
        timeZone: 'UTC',
        month: 'short',
        day: 'numeric',
      }).format(new Date(dateStr + 'T12:00:00Z'));
    }

    function ensureArcs() {
      const year = Number(state.dateStr.slice(0, 4));
      const seasonKey = `${state.latitude.toFixed(4)}:${state.longitude.toFixed(4)}:${year}`;
      if (state.cacheKey !== seasonKey) {
        state.cacheKey = seasonKey;
        state.juneArc = computeDayArc(`${year}-06-21`, state.latitude, state.longitude, 72);
        state.decArc = computeDayArc(`${year}-12-21`, state.latitude, state.longitude, 72);
      }
      if (!state.activeArc || state.activeArc.dateStr !== state.dateStr ||
          state.activeArc.lat !== state.latitude || state.activeArc.lon !== state.longitude) {
        const arc = computeDayArc(state.dateStr, state.latitude, state.longitude, 96);
        arc.lat = state.latitude;
        arc.lon = state.longitude;
        state.activeArc = arc;
      }
    }

    function currentSunSample() {
      ensureArcs();
      const hit = findElevationTime(
        state.activeArc.points,
        state.activeArc.noon.ms,
        state.elevation,
        state.direction,
        state.latitude,
        state.longitude,
      );
      if (hit) return { ...hit, reachable: true };
      const fallback = state.elevation > state.activeArc.noon.elevation
        ? state.activeArc.noon
        : {
          ...state.activeArc.points[0],
          elevation: state.activeArc.minElevation,
        };
      return {
        ms: null,
        elevation: state.elevation,
        azimuth: fallback.azimuth,
        direction: state.direction,
        reachable: false,
      };
    }

    function computeCameraBasis(width, height) {
      const dist = 3.2;
      const targetY = 0.16;
      const az = state.camAz * DEG;
      const pitch = state.camPitch * DEG;
      const camX = dist * Math.cos(pitch) * Math.sin(az);
      const camY = targetY + dist * Math.sin(pitch);
      const camZ = -dist * Math.cos(pitch) * Math.cos(az);

      let fx = -camX;
      let fy = targetY - camY;
      let fz = -camZ;
      const fLen = Math.hypot(fx, fy, fz) || 1;
      fx /= fLen;
      fy /= fLen;
      fz /= fLen;

      // right = normalize(cross(F, worldUp(0,1,0))) = (-fz, 0, fx)
      let rx = -fz;
      let ry = 0;
      let rz = fx;
      const rLen = Math.hypot(rx, rz) || 1;
      rx /= rLen;
      rz /= rLen;

      // up = cross(R, F)
      const ux = ry * fz - rz * fy;
      const uy = rz * fx - rx * fz;
      const uz = rx * fy - ry * fx;

      const focal = Math.min(width, height) * 1.18;
      const cx0 = width * 0.5;
      const cy0 = height * 0.56;

      return {
        project(point) {
          const vx = point[0] - camX;
          const vy = point[1] - camY;
          const vz = point[2] - camZ;
          const cz = vx * fx + vy * fy + vz * fz;
          if (cz <= 0.15) return null;
          const cx = vx * rx + vy * ry + vz * rz;
          const cy = vx * ux + vy * uy + vz * uz;
          const scale = focal / cz;
          return {
            x: cx0 + cx * scale,
            y: cy0 - cy * scale,
            depth: cz,
            scale,
          };
        },
      };
    }

    function drawPath3D(proj, pts, style) {
      ctx.save();
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = style.width || 1.5;
      if (style.dash) ctx.setLineDash(style.dash);
      if (style.cap) ctx.lineCap = style.cap;
      ctx.beginPath();
      let penDown = false;
      for (const p of pts) {
        const s = proj.project(p);
        if (!s) {
          penDown = false;
          continue;
        }
        if (!penDown) {
          ctx.moveTo(s.x, s.y);
          penDown = true;
        } else {
          ctx.lineTo(s.x, s.y);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    function drawPolygon3D(proj, pts, fill, stroke, lineWidth = 1) {
      const projected = pts.map((p) => proj.project(p));
      if (projected.some((p) => !p)) return;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(projected[0].x, projected[0].y);
      for (let i = 1; i < projected.length; i += 1) {
        ctx.lineTo(projected[i].x, projected[i].y);
      }
      ctx.closePath();
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lineWidth;
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawSkyBackdrop(width, height, el, sunScr) {
      const grad = ctx.createLinearGradient(0, 0, 0, height);
      if (el < -6) {
        grad.addColorStop(0, '#090f1e');
        grad.addColorStop(0.65, '#121b33');
        grad.addColorStop(1, '#1a233b');
      } else if (el < 0) {
        grad.addColorStop(0, '#101b36');
        grad.addColorStop(0.55, '#25294a');
        grad.addColorStop(1, '#3d2f4b');
      } else if (el < 12) {
        grad.addColorStop(0, '#102440');
        grad.addColorStop(0.55, '#1f3a5c');
        grad.addColorStop(1, '#433845');
      } else {
        grad.addColorStop(0, '#102642');
        grad.addColorStop(0.6, '#1b3b61');
        grad.addColorStop(1, '#22364d');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      if (sunScr && el >= -12) {
        const glowRadius = Math.max(width, height) * 0.42;
        const glow = ctx.createRadialGradient(
          sunScr.x, sunScr.y, 4,
          sunScr.x, sunScr.y, glowRadius,
        );
        if (el < 0) {
          glow.addColorStop(0, 'rgba(244, 152, 118, 0.28)');
          glow.addColorStop(0.45, 'rgba(139, 92, 165, 0.12)');
          glow.addColorStop(1, 'rgba(139, 92, 165, 0)');
        } else if (el < 12) {
          glow.addColorStop(0, 'rgba(255, 196, 94, 0.34)');
          glow.addColorStop(0.4, 'rgba(245, 152, 66, 0.12)');
          glow.addColorStop(1, 'rgba(245, 152, 66, 0)');
        } else {
          glow.addColorStop(0, 'rgba(255, 234, 168, 0.24)');
          glow.addColorStop(0.45, 'rgba(120, 185, 255, 0.08)');
          glow.addColorStop(1, 'rgba(120, 185, 255, 0)');
        }
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, width, height);
      }
    }

    function drawCompassGround(proj) {
      const ringPts = [];
      for (let deg = 0; deg <= 360; deg += 5) {
        ringPts.push(skyPoint(0, deg, 1.0));
      }
      drawPolygon3D(proj, ringPts, 'rgba(14, 24, 38, 0.62)', 'rgba(186, 212, 238, 0.42)', 1.5);

      for (const r of [0.35, 0.68]) {
        const pts = [];
        for (let deg = 0; deg <= 360; deg += 10) {
          pts.push(skyPoint(0, deg, r));
        }
        drawPath3D(proj, pts, { stroke: 'rgba(186, 212, 238, 0.12)', width: 1 });
      }

      // Crosshairs (N-S and E-W)
      drawPath3D(proj, [skyPoint(0, 0, 1), skyPoint(0, 180, 1)], {
        stroke: 'rgba(186, 212, 238, 0.16)',
        width: 1,
      });
      drawPath3D(proj, [skyPoint(0, 90, 1), skyPoint(0, 270, 1)], {
        stroke: 'rgba(186, 212, 238, 0.16)',
        width: 1,
      });

      // Compass ticks around perimeter
      for (let deg = 0; deg < 360; deg += 15) {
        const major = deg % 90 === 0;
        const inner = major ? 0.91 : deg % 45 === 0 ? 0.94 : 0.965;
        drawPath3D(proj, [skyPoint(0, deg, inner), skyPoint(0, deg, 1.0)], {
          stroke: major ? 'rgba(226, 238, 252, 0.6)' : 'rgba(186, 212, 238, 0.25)',
          width: major ? 1.5 : 1,
        });
      }

      // Cardinal labels
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const [label, deg, major] of [
        ['N', 0, true], ['NE', 45, false], ['E', 90, true], ['SE', 135, false],
        ['S', 180, true], ['SW', 225, false], ['W', 270, true], ['NW', 315, false],
      ]) {
        const pos = proj.project(skyPoint(0, deg, 1.12));
        if (!pos) continue;
        const isFacing = Math.abs(((deg - state.facing + 540) % 360) - 180) < 22.5;
        ctx.font = major ? '700 12px -apple-system, BlinkMacSystemFont, sans-serif'
          : '500 10px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.fillStyle = isFacing
          ? '#7dd3fc'
          : major ? 'rgba(232, 242, 252, 0.9)' : 'rgba(186, 212, 238, 0.48)';
        ctx.fillText(label, pos.x, pos.y);
      }
      ctx.restore();
    }

    function drawCameraFov(proj, sunInFrame) {
      const leftAz = state.facing - HALF_FOV_DEG;
      const rightAz = state.facing + HALF_FOV_DEG;
      const groundWedge = [[0, 0, 0]];
      for (let a = leftAz; a <= rightAz + 0.01; a += 4) {
        groundWedge.push(skyPoint(0, a, 0.96));
      }
      const fill = sunInFrame ? 'rgba(56, 189, 248, 0.22)' : 'rgba(56, 189, 248, 0.13)';
      const edge = sunInFrame ? 'rgba(125, 211, 252, 0.72)' : 'rgba(125, 211, 252, 0.44)';
      drawPolygon3D(proj, groundWedge, fill, edge, 1.2);

      // Subtle 3D upper frustum edges (representing ~36 deg vertical lens cone)
      const topLeft = skyPoint(24, leftAz, 0.88);
      const topRight = skyPoint(24, rightAz, 0.88);
      const botLeft = skyPoint(0, leftAz, 0.96);
      const botRight = skyPoint(0, rightAz, 0.96);
      drawPath3D(proj, [[0, 0, 0], topLeft, botLeft], { stroke: 'rgba(125, 211, 252, 0.22)', width: 1 });
      drawPath3D(proj, [[0, 0, 0], topRight, botRight], { stroke: 'rgba(125, 211, 252, 0.22)', width: 1 });
      drawPath3D(proj, [topLeft, skyPoint(24, state.facing, 0.88), topRight], {
        stroke: 'rgba(125, 211, 252, 0.28)',
        width: 1,
        dash: [3, 3],
      });

      // Center camera sighting axis
      drawPath3D(proj, [[0, 0, 0], skyPoint(0, state.facing, 0.98)], {
        stroke: 'rgba(125, 211, 252, 0.65)',
        width: 1.4,
        dash: [4, 4],
      });

      // Stylized 3D camera body marker at center
      const origin = proj.project([0, 0.02, 0]);
      const tip = proj.project(skyPoint(0, state.facing, 0.14));
      if (origin && tip) {
        ctx.save();
        ctx.strokeStyle = '#e0f2fe';
        ctx.lineWidth = 3;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(origin.x, origin.y);
        ctx.lineTo(tip.x, tip.y);
        ctx.stroke();

        ctx.fillStyle = '#0ea5e9';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(origin.x, origin.y, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    function drawDomeWireframe(proj) {
      for (const el of [15, 30, 45, 60]) {
        const pts = [];
        for (let az = 0; az <= 360; az += 10) {
          pts.push(skyPoint(el, az, 1.0));
        }
        drawPath3D(proj, pts, { stroke: 'rgba(205, 224, 245, 0.1)', width: 1 });
      }
      for (const az of [0, 90]) {
        const pts = [];
        for (let el = 0; el <= 180; el += 5) {
          const degEl = el <= 90 ? el : 180 - el;
          const degAz = el <= 90 ? az : az + 180;
          pts.push(skyPoint(degEl, degAz, 1.0));
        }
        drawPath3D(proj, pts, { stroke: 'rgba(205, 224, 245, 0.1)', width: 1 });
      }

      // Highlighted ring at the currently selected elevation angle
      const targetEl = state.elevation;
      const ring = [];
      for (let az = 0; az <= 360; az += 6) {
        ring.push(skyPoint(targetEl, az, 1.0));
      }
      drawPath3D(proj, ring, {
        stroke: targetEl >= 0 ? 'rgba(251, 191, 36, 0.36)' : 'rgba(167, 139, 250, 0.42)',
        width: 1.25,
        dash: [5, 5],
      });
    }

    function drawOutlinedText(text, x, y, fill) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(10, 18, 32, 0.85)';
      ctx.strokeText(text, x, y);
      ctx.fillStyle = fill;
      ctx.fillText(text, x, y);
      ctx.restore();
    }

    function drawSolsticeEnvelope(proj) {
      if (!state.juneArc || !state.decArc) return;
      const junAbove = state.juneArc.points.filter((p) => p.elevation >= -0.833);
      const decAbove = state.decArc.points.filter((p) => p.elevation >= -0.833);
      if (junAbove.length > 2) {
        drawPath3D(
          proj,
          junAbove.map((p) => skyPoint(p.elevation, p.azimuth, 1.0)),
          { stroke: 'rgba(253, 224, 140, 0.28)', width: 1.2, dash: [4, 4] },
        );
      }
      if (decAbove.length > 2) {
        drawPath3D(
          proj,
          decAbove.map((p) => skyPoint(p.elevation, p.azimuth, 1.0)),
          { stroke: 'rgba(147, 197, 253, 0.34)', width: 1.2, dash: [4, 4] },
        );
      }
      // Subtle solstice noon peak labels
      ctx.save();
      ctx.font = '600 10px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const [arc, tag, color] of [
        [state.juneArc, 'Jun', 'rgba(253, 224, 140, 0.85)'],
        [state.decArc, 'Dec', 'rgba(147, 197, 253, 0.88)'],
      ]) {
        if (arc.noon.elevation < 0) continue;
        const p = proj.project(skyPoint(arc.noon.elevation + 4, arc.noon.azimuth, 1.04));
        if (!p) continue;
        drawOutlinedText(`${tag} ${round1(arc.noon.elevation)}°`, p.x, p.y, color);
      }
      ctx.restore();
    }

    function drawActiveDayArc(proj) {
      const pts = state.activeArc.points;
      const visible = pts.filter((p) => p.elevation >= -18);
      state.arcScreen = [];
      for (const p of visible) {
        const s = proj.project(skyPoint(p.elevation, p.azimuth, 1.0));
        if (s) state.arcScreen.push({ x: s.x, y: s.y, point: p });
      }

      // Split into twilight (below horizon) and daylight (above horizon) segments
      const twilightMorning = [];
      const daylight = [];
      const twilightEvening = [];
      for (const p of visible) {
        const v = skyPoint(p.elevation, p.azimuth, 1.0);
        if (p.elevation >= -0.833) {
          daylight.push(v);
        } else if (p.direction === 'rising') {
          twilightMorning.push(v);
        } else {
          twilightEvening.push(v);
        }
      }
      if (twilightMorning.length > 1) {
        drawPath3D(proj, twilightMorning, {
          stroke: 'rgba(167, 139, 250, 0.58)',
          width: 1.75,
          dash: [3, 4],
        });
      }
      if (twilightEvening.length > 1) {
        drawPath3D(proj, twilightEvening, {
          stroke: 'rgba(167, 139, 250, 0.58)',
          width: 1.75,
          dash: [3, 4],
        });
      }
      if (daylight.length > 1) {
        // Soft outer glow + sharp core
        drawPath3D(proj, daylight, { stroke: 'rgba(251, 191, 36, 0.25)', width: 6, cap: 'round' });
        drawPath3D(proj, daylight, { stroke: '#fcd34d', width: 2.3, cap: 'round' });
      }

      // Sunrise / sunset horizon dots
      for (const [marker, label] of [
        [state.activeArc.sunrise, 'Rise'],
        [state.activeArc.sunset, 'Set'],
      ]) {
        if (!marker) continue;
        const p = proj.project(skyPoint(0, marker.azimuth, 1.0));
        if (!p) continue;
        ctx.save();
        ctx.fillStyle = '#fef08a';
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.font = '600 10px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        drawOutlinedText(label, p.x, p.y - 10, 'rgba(254, 240, 138, 0.92)');
        ctx.restore();
      }

      // Saved sun-angle rules plotted as pinned diamonds on the arc
      for (const rule of state.savedSunRules) {
        const hit = findElevationTime(
          state.activeArc.points,
          state.activeArc.noon.ms,
          rule.elevation,
          rule.direction,
          state.latitude,
          state.longitude,
        );
        if (!hit) continue;
        const p = proj.project(skyPoint(hit.elevation, hit.azimuth, 1.0));
        if (!p) continue;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(Math.PI / 4);
        ctx.fillStyle = '#38bdf8';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.4;
        ctx.fillRect(-3.5, -3.5, 7, 7);
        ctx.strokeRect(-3.5, -3.5, 7, 7);
        ctx.restore();
      }
    }

    function drawSunAndAngleWedge(proj, sample) {
      const sun3D = skyPoint(sample.elevation, sample.azimuth, 1.0);
      const groundAz3D = skyPoint(0, sample.azimuth, 1.0);
      const plumbBase = [sun3D[0], 0, sun3D[2]];
      const sunScr = proj.project(sun3D);
      state.sunScreen = sunScr;

      // Ground azimuth line from center camera to horizon bearing
      drawPath3D(proj, [[0, 0, 0], groundAz3D], {
        stroke: sample.reachable ? 'rgba(251, 191, 36, 0.5)' : 'rgba(248, 113, 113, 0.45)',
        width: 1.35,
      });

      // Opposite ground shadow ray when sun is above horizon
      if (sample.reachable && sample.elevation > 0.2) {
        const shadowLen = clamp(0.95 / Math.tan(Math.max(sample.elevation, 12) * DEG), 0.22, 0.88);
        const shadowTip = skyPoint(0, normAngle(sample.azimuth + 180), shadowLen);
        drawPath3D(proj, [[0, 0, 0], shadowTip], {
          stroke: 'rgba(15, 23, 42, 0.72)',
          width: 3.5,
          cap: 'round',
        });
      }

      // Vertical plumb line from sun to horizon plane
      drawPath3D(proj, [plumbBase, sun3D], {
        stroke: sample.elevation >= 0 ? 'rgba(253, 224, 71, 0.45)' : 'rgba(167, 139, 250, 0.5)',
        width: 1.15,
        dash: [3, 3],
      });

      // 3D Elevation Angle Wedge between horizon and sun ray
      const wedgeRadius = 0.5;
      const wedgePts = [[0, 0, 0]];
      const steps = Math.max(4, Math.ceil(Math.abs(sample.elevation) / 3));
      for (let i = 0; i <= steps; i += 1) {
        const a = (sample.elevation * i) / steps;
        wedgePts.push(skyPoint(a, sample.azimuth, wedgeRadius));
      }
      const wedgeFill = !sample.reachable
        ? 'rgba(248, 113, 113, 0.22)'
        : sample.elevation >= 0
          ? 'rgba(251, 191, 36, 0.24)'
          : 'rgba(167, 139, 250, 0.24)';
      const wedgeStroke = !sample.reachable
        ? 'rgba(248, 113, 113, 0.8)'
        : sample.elevation >= 0
          ? 'rgba(253, 224, 71, 0.85)'
          : 'rgba(196, 181, 253, 0.85)';
      drawPolygon3D(proj, wedgePts, wedgeFill, wedgeStroke, 1.3);

      // Sun ray from center to sun orb
      drawPath3D(proj, [[0, 0, 0], sun3D], {
        stroke: wedgeStroke,
        width: 1.35,
      });

      // Floating degree label on the wedge
      const labelPos = proj.project(skyPoint(sample.elevation * 0.52, sample.azimuth, wedgeRadius + 0.14));
      if (labelPos) {
        const sign = sample.elevation > 0 ? '+' : '';
        ctx.save();
        ctx.font = '700 11px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        drawOutlinedText(`${sign}${round1(sample.elevation)}°`, labelPos.x, labelPos.y, '#ffffff');
        ctx.restore();
      }

      if (!sunScr) return;

      // Glowing 3D sun orb
      ctx.save();
      const orbRadius = state.dragMode === 'sun' ? 9.5 : state.hoveringSun ? 8.5 : 7.5;
      const halo = ctx.createRadialGradient(
        sunScr.x, sunScr.y, 1,
        sunScr.x, sunScr.y, orbRadius * 3.1,
      );
      if (!sample.reachable) {
        halo.addColorStop(0, 'rgba(248, 113, 113, 0.85)');
        halo.addColorStop(0.5, 'rgba(248, 113, 113, 0.25)');
        halo.addColorStop(1, 'rgba(248, 113, 113, 0)');
      } else if (sample.elevation < 0) {
        halo.addColorStop(0, 'rgba(216, 180, 254, 0.9)');
        halo.addColorStop(0.45, 'rgba(167, 139, 250, 0.3)');
        halo.addColorStop(1, 'rgba(167, 139, 250, 0)');
      } else {
        halo.addColorStop(0, 'rgba(255, 251, 224, 0.95)');
        halo.addColorStop(0.42, 'rgba(251, 191, 36, 0.45)');
        halo.addColorStop(1, 'rgba(251, 191, 36, 0)');
      }
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(sunScr.x, sunScr.y, orbRadius * 3.1, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = !sample.reachable
        ? '#fca5a5'
        : sample.elevation < 0 ? '#ddd6fe' : '#fffbeb';
      ctx.strokeStyle = !sample.reachable
        ? '#dc2626'
        : sample.elevation < 0 ? '#a78bfa' : '#f59e0b';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sunScr.x, sunScr.y, orbRadius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    function updateReadout(sample) {
      const sign = state.elevation > 0 ? '+' : '';
      const dirLabel = state.direction === 'rising' ? 'rising' : 'setting';
      if (elements.dateLabel) {
        elements.dateLabel.textContent = state.animMode === 'year'
          ? formatShortDate(state.dateStr)
          : `Tomorrow (${formatShortDate(state.baseDateStr)})`;
      }
      if (elements.timeOutput) {
        elements.timeOutput.textContent = sample.reachable
          ? formatLocalTime(sample.ms)
          : 'Not reached';
      }
      if (elements.elevationOutput) {
        elements.elevationOutput.textContent =
          `${sign}${round1(state.elevation)}° ${dirLabel} · ${phaseLabel(state.elevation)}`;
      }
      if (elements.azimuthOutput) {
        elements.azimuthOutput.textContent = sample.reachable
          ? `${round1(sample.azimuth)}° ${compassLabel(sample.azimuth)}`
          : '—';
      }
      if (elements.relationOutput) {
        elements.relationOutput.textContent = sample.reachable
          ? cameraRelation(sample.azimuth, state.elevation, state.facing)
          : `Peaks at ${round1(state.activeArc.noon.elevation)}° on ${formatShortDate(state.dateStr)}`;
      }
      if (elements.reachOutput && state.juneArc && state.decArc) {
        const junHit = findElevationTime(
          state.juneArc.points, state.juneArc.noon.ms, state.elevation,
          state.direction, state.latitude, state.longitude,
        );
        const decHit = findElevationTime(
          state.decArc.points, state.decArc.noon.ms, state.elevation,
          state.direction, state.latitude, state.longitude,
        );
        if (junHit && decHit) {
          elements.reachOutput.textContent =
            `All year · Jun ${formatLocalTime(junHit.ms)} (${Math.round(junHit.azimuth)}° ${compassLabel(junHit.azimuth)})` +
            ` to Dec ${formatLocalTime(decHit.ms)} (${Math.round(decHit.azimuth)}° ${compassLabel(decHit.azimuth)})`;
        } else if (junHit || decHit) {
          const lowPeak = Math.min(state.juneArc.noon.elevation, state.decArc.noon.elevation);
          const highPeak = Math.max(state.juneArc.noon.elevation, state.decArc.noon.elevation);
          elements.reachOutput.textContent =
            `Seasonal · Skipped when solar noon stays below ${round1(state.elevation)}°` +
            ` (year noon range ${round1(lowPeak)}° to ${round1(highPeak)}°)`;
        } else {
          const maxPeak = Math.max(state.juneArc.noon.elevation, state.decArc.noon.elevation);
          elements.reachOutput.textContent =
            `Never reached at this latitude (max solar noon ${round1(maxPeak)}°)`;
        }
      }
      if (elements.facingBtn) {
        elements.facingBtn.textContent = `${compassLabel(state.facing)} view`;
      }
    }

    function render() {
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(260, Math.round(rect.width || 380));
      const height = Math.max(190, Math.round(rect.height || 240));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
      }
      ctx.save();
      ctx.scale(dpr, dpr);

      const sample = currentSunSample();
      const proj = computeCameraBasis(width, height);
      const sunScr = proj.project(skyPoint(sample.elevation, sample.azimuth, 1.0));
      const delta = ((sample.azimuth - state.facing + 540) % 360) - 180;
      const sunInFrame = sample.reachable && sample.elevation >= -0.833 && Math.abs(delta) <= HALF_FOV_DEG;

      drawSkyBackdrop(width, height, sample.elevation, sunScr);
      drawCompassGround(proj);
      drawCameraFov(proj, sunInFrame);
      drawDomeWireframe(proj);
      drawSolsticeEnvelope(proj);
      drawActiveDayArc(proj);
      drawSunAndAngleWedge(proj, sample);

      // Subtle top-left badge during animations
      if (state.animMode) {
        const badge = state.animMode === 'year'
          ? `Year sweep · ${formatShortDate(state.dateStr)}`
          : `Day sweep · ${formatLocalTime(sample.ms)}`;
        ctx.save();
        ctx.font = '600 11px -apple-system, BlinkMacSystemFont, sans-serif';
        const padX = 9;
        const textW = ctx.measureText(badge).width;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
        ctx.beginPath();
        ctx.roundRect(10, 10, textW + padX * 2, 22, 11);
        ctx.fill();
        ctx.fillStyle = '#f8fafc';
        ctx.textBaseline = 'middle';
        ctx.fillText(badge, 10 + padX, 21);
        ctx.restore();
      }

      ctx.restore();
      updateReadout(sample);
    }

    function stopAnimation() {
      if (!state.animMode) return;
      state.animMode = null;
      state.dateStr = state.baseDateStr;
      elements.playDay?.setAttribute('aria-pressed', 'false');
      elements.playYear?.setAttribute('aria-pressed', 'false');
      if (elements.playDay) elements.playDay.textContent = 'Play day';
      if (elements.playYear) elements.playYear.textContent = 'Play year';
      render();
    }

    function scheduleTick() {
      if (state.rafId) return;
      state.lastFrameTime = performance.now();
      state.rafId = requestAnimationFrame(tick);
    }

    function tick(now) {
      state.rafId = 0;
      const dt = Math.min(0.08, Math.max(0.001, (now - state.lastFrameTime) / 1000));
      state.lastFrameTime = now;
      let needsMore = false;

      // Smoothly ease camera view transitions
      const dAz = ((state.targetCamAz - state.camAz + 540) % 360) - 180;
      const dPitch = state.targetCamPitch - state.camPitch;
      if (Math.abs(dAz) > 0.15 || Math.abs(dPitch) > 0.15) {
        const k = reducedMotion() ? 1 : Math.min(1, dt * 10);
        state.camAz = normAngle(state.camAz + dAz * k);
        state.camPitch += dPitch * k;
        needsMore = true;
      }

      if (state.animMode === 'day') {
        ensureArcs();
        const visible = state.activeArc.points.filter((p) => p.elevation >= -18);
        if (visible.length > 1) {
          state.animDayProgress = (state.animDayProgress + dt * 0.14) % 1;
          const idx = Math.floor(state.animDayProgress * (visible.length - 1));
          const frac = state.animDayProgress * (visible.length - 1) - idx;
          const a = visible[idx];
          const b = visible[Math.min(visible.length - 1, idx + 1)];
          const el = round1(clamp(a.elevation + (b.elevation - a.elevation) * frac, -18, 89));
          state.elevation = el;
          state.direction = a.direction;
          callbacks.onChange?.(state.elevation, state.direction, false);
          needsMore = true;
        }
      } else if (state.animMode === 'year') {
        const year = Number(state.baseDateStr.slice(0, 4));
        state.animYearDay = (state.animYearDay + dt * 48) % 365;
        state.dateStr = dayOfYearToDateStr(year, Math.floor(state.animYearDay));
        needsMore = true;
      }

      render();
      if (needsMore) scheduleTick();
    }

    function pointerCoords(event) {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    function nearestArcPoint(px, py) {
      let best = null;
      let bestDist = Infinity;
      for (const item of state.arcScreen) {
        const d = Math.hypot(item.x - px, item.y - py);
        if (d < bestDist) {
          bestDist = d;
          best = item;
        }
      }
      return best ? { ...best, dist: bestDist } : null;
    }

    function applyArcScrub(px, py) {
      const hit = nearestArcPoint(px, py);
      if (!hit) return;
      const nextEl = round1(clamp(hit.point.elevation, -18, 89));
      const nextDir = hit.point.direction;
      if (nextEl !== state.elevation || nextDir !== state.direction) {
        state.elevation = nextEl;
        state.direction = nextDir;
        callbacks.onChange?.(state.elevation, state.direction, true);
        render();
      }
    }

    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      stopAnimation();
      const pt = pointerCoords(event);
      const nearSun =
        state.sunScreen && Math.hypot(state.sunScreen.x - pt.x, state.sunScreen.y - pt.y) <= 26;
      const nearArc = nearestArcPoint(pt.x, pt.y);
      if (nearSun || (nearArc && nearArc.dist <= 18)) {
        state.dragMode = 'sun';
        applyArcScrub(pt.x, pt.y);
      } else {
        state.dragMode = 'orbit';
      }
      state.lastPointer = pt;
      canvas.setPointerCapture?.(event.pointerId);
      canvas.style.cursor = 'grabbing';
      event.preventDefault();
    });

    canvas.addEventListener('pointermove', (event) => {
      const pt = pointerCoords(event);
      if (state.dragMode === 'sun') {
        applyArcScrub(pt.x, pt.y);
        return;
      }
      if (state.dragMode === 'orbit' && state.lastPointer) {
        const dx = pt.x - state.lastPointer.x;
        const dy = pt.y - state.lastPointer.y;
        state.lastPointer = pt;
        state.camAz = normAngle(state.camAz - dx * 0.55);
        state.camPitch = clamp(state.camPitch + dy * 0.45, 5, 85);
        state.targetCamAz = state.camAz;
        state.targetCamPitch = state.camPitch;
        state.viewMode = 'custom';
        updateViewButtons();
        render();
        return;
      }
      const nearSun =
        state.sunScreen && Math.hypot(state.sunScreen.x - pt.x, state.sunScreen.y - pt.y) <= 26;
      const nearArc = nearestArcPoint(pt.x, pt.y);
      const hovering = Boolean(nearSun || (nearArc && nearArc.dist <= 18));
      if (hovering !== state.hoveringSun) {
        state.hoveringSun = hovering;
        render();
      }
      canvas.style.cursor = hovering ? 'pointer' : 'grab';
    });

    function endDrag(event) {
      if (!state.dragMode) return;
      state.dragMode = null;
      state.lastPointer = null;
      canvas.releasePointerCapture?.(event.pointerId);
      canvas.style.cursor = state.hoveringSun ? 'pointer' : 'grab';
    }
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    function updateViewButtons() {
      elements.viewOrbit?.setAttribute('aria-pressed', String(state.viewMode === 'orbit'));
      elements.facingBtn?.setAttribute('aria-pressed', String(state.viewMode === 'facing'));
      elements.viewTop?.setAttribute('aria-pressed', String(state.viewMode === 'top'));
    }

    function setView(mode) {
      state.viewMode = mode;
      if (mode === 'orbit') {
        state.targetCamAz = normAngle(state.facing + 202);
        state.targetCamPitch = 26;
      } else if (mode === 'facing') {
        state.targetCamAz = normAngle(state.facing + 180);
        state.targetCamPitch = 15;
      } else if (mode === 'top') {
        state.targetCamAz = 180;
        state.targetCamPitch = 83;
      }
      updateViewButtons();
      scheduleTick();
    }

    elements.viewOrbit?.addEventListener('click', () => setView('orbit'));
    elements.facingBtn?.addEventListener('click', () => setView('facing'));
    elements.viewTop?.addEventListener('click', () => setView('top'));

    elements.playDay?.addEventListener('click', () => {
      if (state.animMode === 'day') {
        stopAnimation();
        return;
      }
      stopAnimation();
      state.animMode = 'day';
      state.dateStr = state.baseDateStr;
      state.animDayProgress = 0;
      elements.playDay.setAttribute('aria-pressed', 'true');
      elements.playDay.textContent = 'Stop day';
      scheduleTick();
    });

    elements.playYear?.addEventListener('click', () => {
      if (state.animMode === 'year') {
        stopAnimation();
        return;
      }
      stopAnimation();
      state.animMode = 'year';
      state.animYearDay = dateStrToDayOfYear(state.baseDateStr);
      elements.playYear.setAttribute('aria-pressed', 'true');
      elements.playYear.textContent = 'Stop year';
      scheduleTick();
    });

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => render())
        : null;
    resizeObserver?.observe(canvas);

    return {
      update(config) {
        if (Number.isFinite(config.latitude)) state.latitude = config.latitude;
        if (Number.isFinite(config.longitude)) state.longitude = config.longitude;
        if (config.timezone) state.timezone = config.timezone;
        if (Number.isFinite(config.facing)) {
          const prevFacing = state.facing;
          state.facing = normAngle(config.facing);
          if (state.viewMode === 'orbit' && prevFacing !== state.facing) {
            state.targetCamAz = normAngle(state.facing + 202);
            state.camAz = state.targetCamAz;
          } else if (state.viewMode === 'facing' && prevFacing !== state.facing) {
            state.targetCamAz = normAngle(state.facing + 180);
            state.camAz = state.targetCamAz;
          }
        }
        if (config.dateStr) {
          state.baseDateStr = config.dateStr;
          if (state.animMode !== 'year') state.dateStr = config.dateStr;
        }
        if (Number.isFinite(config.elevation)) {
          state.elevation = round1(clamp(config.elevation, -18, 89));
        }
        if (config.direction === 'rising' || config.direction === 'setting') {
          state.direction = config.direction;
        }
        if (Array.isArray(config.savedSunRules)) {
          state.savedSunRules = config.savedSunRules;
        }
        render();
      },
      stopAnimation,
      render,
    };
  }

  globalThis.SunAnglePicker = {
    createSunPicker,
    solarPosition,
    computeDayArc,
    findElevationTime,
    compassLabel,
    phaseLabel,
    cameraRelation,
  };
})();
