export interface ReportSlot {
  title: string;
  userIds: string[];
  from: string;
  to: string;
  /** only calls started in these local hours */
  hours?: number[];
  self: boolean;
}
