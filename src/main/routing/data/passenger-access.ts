import type { RoutingIssue } from '../../../shared/types'

// Public approach points, WGS-84, mainland side first. A pair describes a
// passenger transfer only. It is never a bicycle edge or a ticket guarantee.
export const passengerAccess: NonNullable<RoutingIssue['port']>[] = [
  // https://ka.sz.gov.cn/xxgk/qt/gzdt/content/post_12374502.html
  { name: '莲塘 / 香园围', endpoints: [[114.152468, 22.556801], [114.155344, 22.552598]] },
  // Yuheng Road / Castle Peak Road, San Tin (minibus 75 outside the closed area).
  // https://www.td.gov.hk/tc/traffic_notices/index_id_87449.html
  { name: '福田 / 落马洲支线', endpoints: [[114.063, 22.5203], [114.0778, 22.4985]] },
  // Huanggang station / San Tin Public Transport Interchange.
  // https://www.td.gov.hk/tc/transport_in_hong_kong/land_based_cross_boundary_transport/athp/index.html
  { name: '皇岗 / 新田', endpoints: [[114.06903, 22.5243], [114.08189, 22.5034]] }
]
