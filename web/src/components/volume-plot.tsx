import { useEffect, useRef } from "react";
import { init, use as register, type ComposeOption, type ECharts } from "echarts/core";
import { BarChart, type BarSeriesOption } from "echarts/charts";
import {
  GridComponent,
  TooltipComponent,
  type GridComponentOption,
  type TooltipComponentOption,
} from "echarts/components";
import { LegacyGridContainLabel } from "echarts/features";
import { CanvasRenderer } from "echarts/renderers";

register([BarChart, GridComponent, TooltipComponent, LegacyGridContainLabel, CanvasRenderer]);

type VolumeOption = ComposeOption<BarSeriesOption | GridComponentOption | TooltipComponentOption>;

export function VolumePlot({ option }: { option: VolumeOption }) {
  const container = useRef<HTMLDivElement>(null);
  const plot = useRef<ECharts | null>(null);

  useEffect(() => {
    const element = container.current!;
    const chart = init(element);
    plot.current = chart;
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(element);
    return () => {
      observer.disconnect();
      chart.dispose();
      plot.current = null;
    };
  }, []);

  useEffect(() => {
    plot.current?.setOption(option, { notMerge: true });
  }, [option]);

  return <div data-slot="echart" ref={container} className="size-full" />;
}
