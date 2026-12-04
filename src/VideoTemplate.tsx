import React from "react";
import {
  AbsoluteFill,
  Audio,
  Img,
  interpolate,
  Sequence,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

export type SceneItem = {
  id: string;
  displayText: string;
  ttsText?: string;
  text?: string;
  image: string; // relative to public/
  audio: string; // relative to public/
  durationInFrames: number;
};

export type AutoVideoProps = {
  title?: string;
  hasBgm?: boolean;
  scenes: SceneItem[];
};

const SceneSlide: React.FC<{ scene: SceneItem; index: number }> = ({
  scene,
  index,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const dur = Math.max(1, scene.durationInFrames);

  // Smooth Ken Burns zoom (1.06 -> 1.18 crops bottom-right watermarks cleanly) & gentle pan
  const scale = interpolate(frame, [0, dur], [1.06, 1.18], {
    extrapolateRight: "clamp",
  });
  const panX =
    index % 2 === 1
      ? interpolate(frame, [0, dur], [-18, 18], { extrapolateRight: "clamp" })
      : interpolate(frame, [0, dur], [18, -18], { extrapolateRight: "clamp" });

  // Soft edge cross-fade
  const fadeIn = interpolate(frame, [0, Math.min(8, dur / 2)], [0, 1], {
    extrapolateRight: "clamp",
  });
  const fadeOut = interpolate(
    frame,
    [Math.max(0, dur - 8), dur],
    [1, 0],
    { extrapolateLeft: "clamp", extrapolateRight: "clamp" }
  );
  const opacity = Math.min(fadeIn, fadeOut);

  // Subtitle entrance motion
  const subY = interpolate(frame, [0, Math.min(10, fps * 0.35)], [14, 0], {
    extrapolateRight: "clamp",
  });
  const subOpacity = interpolate(frame, [0, Math.min(8, fps * 0.25)], [0, 1], {
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill style={{ backgroundColor: "#060910", opacity, overflow: "hidden" }}>
      {/* Ken Burns Visual Layer */}
      {scene.image ? (
        <AbsoluteFill
          style={{
            transform: `scale(${scale}) translateX(${panX}px)`,
          }}
        >
          <Img
            src={staticFile(scene.image)}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
        </AbsoluteFill>
      ) : (
        <AbsoluteFill
          style={{
            background:
              "radial-gradient(ellipse at 50% 40%, #162336 0%, #070B12 75%)",
          }}
        />
      )}

      {/* Bottom Cinematic Gradient Scrim for Crisp Subtitle Readability */}
      <AbsoluteFill
        style={{
          pointerEvents: "none",
          background:
            "linear-gradient(to top, rgba(4, 6, 11, 0.92) 0%, rgba(4, 6, 11, 0.56) 34%, rgba(4, 6, 11, 0.08) 65%, rgba(4, 6, 11, 0.35) 100%)",
        }}
      />

      {/* Subtitle Block inside 9:16 Safe Zone */}
      <div
        style={{
          position: "absolute",
          left: 64,
          right: 92,
          bottom: 300,
          display: "flex",
          justifyContent: "center",
          opacity: subOpacity,
          transform: `translateY(${subY}px)`,
          zIndex: 20,
        }}
      >
        <div
          style={{
            background: "rgba(4, 7, 13, 0.62)",
            backdropFilter: "blur(6px)",
            border: "1px solid rgba(148, 163, 184, 0.22)",
            borderRadius: 16,
            padding: "18px 28px",
            textAlign: "center",
            maxWidth: 910,
            fontFamily: "'Segoe UI', 'Roboto', 'Arial', sans-serif",
            fontWeight: 800,
            fontSize: 42,
            lineHeight: 1.35,
            color: "#F8FAFC",
            textShadow: "0 3px 12px rgba(0, 0, 0, 0.95)",
          }}
        >
          {scene.displayText || scene.text}
        </div>
      </div>

      {/* Scene Voiceover Audio */}
      {scene.audio && <Audio src={staticFile(scene.audio)} volume={1.0} />}
    </AbsoluteFill>
  );
};

export const VideoTemplate: React.FC<AutoVideoProps> = ({
  title,
  hasBgm,
  scenes,
}) => {
  let cursor = 0;

  return (
    <AbsoluteFill style={{ backgroundColor: "#060910" }}>
      {(scenes || []).map((scene, index) => {
        const from = cursor;
        const dur = Math.max(1, Math.round(scene.durationInFrames || 90));
        cursor += dur;
        return (
          <Sequence
            key={scene.id || `scene_${index}`}
            from={from}
            durationInFrames={dur}
            name={scene.id || `Scene_${index + 1}`}
          >
            <SceneSlide scene={scene} index={index} />
          </Sequence>
        );
      })}

      {/* Subtle Top Topic Header Pill */}
      {title && (
        <div
          style={{
            position: "absolute",
            top: 148,
            left: 64,
            right: 64,
            display: "flex",
            justifyContent: "center",
            pointerEvents: "none",
            zIndex: 30,
          }}
        >
          <div
            style={{
              padding: "10px 24px",
              borderRadius: 999,
              background: "rgba(6, 10, 18, 0.68)",
              border: "1px solid rgba(56, 189, 248, 0.42)",
              fontFamily: "'Segoe UI', 'Roboto', sans-serif",
              fontWeight: 800,
              fontSize: 22,
              letterSpacing: 2,
              color: "#38BDF8",
              textTransform: "uppercase",
            }}
          >
            {title}
          </div>
        </div>
      )}

      {/* Optional Background Music (assets/bgm.mp3 -> public/bgm.mp3) */}
      {hasBgm && <Audio src={staticFile("bgm.mp3")} volume={0.12} loop />}
    </AbsoluteFill>
  );
};
