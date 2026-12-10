export function doExportName(pluginName: string, className: string): string {
  return `P_${pluginName.replace(/[^A-Za-z0-9]/g, '_')}_${className}`
}
