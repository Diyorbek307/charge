/**
 * Cars that charge from a plug: electric, and hybrids with a socket (plug-in
 * and range-extender). A hybrid without a socket never comes to a charger, so
 * it is not here. Brands go in the order drivers in Uzbekistan meet them;
 * the first-run screen shows the first ones, the profile shows all.
 */
export const EV_MODELS: Record<string, string[]> = {
  BYD: [
    'Seagull', 'Dolphin', 'e2', 'Yuan Up', 'Atto 3', 'Qin Plus EV', 'Seal', 'Seal 06 EV', 'Song Plus EV', 'Sealion 07', 'Han EV', 'Tang EV',
    'Chazor', 'Qin Plus DM-i', 'Qin L DM-i', 'Destroyer 05', 'Seal 06 DM-i', 'Song Pro DM-i', 'Song Plus DM-i', 'Song L DM-i', 'Frigate 07', 'Han DM-i', 'Tang DM-i',
  ],
  Chevrolet: ['Bolt EV', 'Bolt EUV', 'Equinox EV', 'Blazer EV', 'Menlo', 'Volt'],
  Zeekr: ['001', '007', '7X', 'X', '009', 'Mix', '9X'],
  'Li Auto': ['L6', 'L7', 'L8', 'L9', 'Mega', 'i6', 'i8'],
  Leapmotor: ['T03', 'B10', 'C01', 'C10', 'C11', 'C16'],
  Changan: ['Deepal SL03', 'Deepal S07', 'Deepal L07', 'Deepal S05', 'Lumin', 'Qiyuan A05', 'Qiyuan A07', 'Qiyuan Q05', 'UNI-K iDD', 'UNI-V iDD'],
  Geely: ['EX2', 'Geometry C', 'Galaxy E5', 'Galaxy E8', 'Galaxy L6', 'Galaxy L7', 'Galaxy Starship 7'],
  Hyundai: ['Ioniq 5', 'Ioniq 6', 'Ioniq 9', 'Kona Electric', 'Inster', 'Tucson Plug-in Hybrid', 'Santa Fe Plug-in Hybrid'],
  Kia: ['EV3', 'EV4', 'EV5', 'EV6', 'EV9', 'Niro EV', 'Niro Plug-in Hybrid', 'Sportage Plug-in Hybrid', 'Sorento Plug-in Hybrid'],
  Tesla: ['Model 3', 'Model Y', 'Model S', 'Model X', 'Cybertruck'],
  Volkswagen: ['ID.3', 'ID.4', 'ID.5', 'ID.6', 'ID.7', 'ID. Buzz', 'ID. Unyx', 'Tiguan eHybrid', 'Passat GTE', 'Golf GTE'],
  Toyota: ['bZ3', 'bZ3X', 'bZ4X', 'bZ5', 'Prius Plug-in Hybrid', 'RAV4 Plug-in Hybrid'],
  BMW: ['i3', 'i4', 'i5', 'i7', 'iX', 'iX1', 'iX3'],
  Mercedes: ['EQA', 'EQB', 'EQC', 'EQE', 'EQS'],
  Audi: ['e-tron', 'Q4 e-tron', 'Q6 e-tron', 'Q8 e-tron', 'A6 e-tron'],
  Nio: ['ET5', 'ET7', 'ES6', 'ES8', 'EC6'],
};

/** How many brands the first-run screen shows before «Другая». */
export const FIRST_RUN_BRANDS = 11;
