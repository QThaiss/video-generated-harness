import React from "react";
import { CalculateMetadataFunction, Composition } from "remotion";
import { AutoVideoProps, VideoTemplate } from "./VideoTemplate";

const FPS = 30;

const defaultProps: AutoVideoProps = {
  title: "Auto Video Preview",
  hasBgm: false,
  scenes: [
    {
      id: "scene_1",
      displayText: "Chạy node pipeline.js \"Chủ đề\" để tự động tạo video dọc 9:16.",
      ttsText: "Chạy node pipeline để tự động tạo video dọc chín chia mười sáu.",
      image: "",
      audio: "",
      durationInFrames: 120,
    },
  ],
};

const calculateMetadata: CalculateMetadataFunction<AutoVideoProps> = ({
  props,
}) => {
  const totalFrames = (props.scenes || []).reduce(
    (sum, s) => sum + Math.max(1, Math.round(s.durationInFrames || 0)),
    0
  );
  return {
    durationInFrames: Math.max(30, totalFrames),
    fps: FPS,
    width: 1080,
    height: 1920,
  };
};

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="AutoVideo"
      component={VideoTemplate}
      durationInFrames={120}
      fps={FPS}
      width={1080}
      height={1920}
      defaultProps={defaultProps}
      calculateMetadata={calculateMetadata}
    />
  );
};
