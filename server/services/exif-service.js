/**
 * EXIF 服务 - EXIF 元数据读写
 * 
 * @module exif-service
 * @description 供下载功能使用的 EXIF 读写服务
 */

const fs = require('fs');
const path = require('path');
const { APP_IDENTIFIER, APP_VERSION } = require('../constants/app-info');
const { resolveCaptureTime } = require('../utils/capture-time');
const { isFilmPipelineSource } = require('../../packages/shared/photographyMode');

// 使用 piexifjs 处理 JPEG EXIF (轻量级，纯 JavaScript)
// 如果需要更完整的支持，可以考虑 exif-parser 或 sharp 的 metadata
let piexif;
try {
  piexif = require('piexifjs');
} catch (e) {
  console.warn('[ExifService] piexifjs not installed, EXIF writing will be limited');
  piexif = null;
}

// 使用 exiftool-vendored 处理完整的 EXIF/XMP 写入
let exiftool;
try {
  const { ExifTool, DefaultExiftoolArgs } = require('exiftool-vendored');
  exiftool = new ExifTool({ exiftoolArgs: ['-config', path.join(__dirname, '../config/exiftool.config'), ...DefaultExiftoolArgs] });
} catch (e) {
  console.warn('[ExifService] exiftool-vendored not installed, XMP writing will be limited');
  exiftool = null;
}

// ============================================================================
// 常量定义
// ============================================================================

/**
 * 支持的 EXIF 标签映射
 * 数据库字段 -> EXIF 标签
 */
const EXIF_TAG_MAPPING = {
  // 相机信息
  camera_make: 'Make',
  camera_model: 'Model',
  lens: 'LensModel',
  
  // 拍摄参数
  aperture: 'FNumber',
  shutter_speed: 'ExposureTime',
  iso: 'ISOSpeedRatings',
  focal_length: 'FocalLength',
  
  // 时间
  date_taken: 'DateTimeOriginal',
  
  // GPS
  latitude: 'GPSLatitude',
  longitude: 'GPSLongitude',
  altitude: 'GPSAltitude',
  
  // 描述
  caption: 'ImageDescription',
  notes: 'UserComment',
  photographer: 'Artist',
};

/**
 * EXIF 写入选项默认值
 */
const DEFAULT_EXIF_OPTIONS = {
  camera: true,       // 相机/镜头信息
  shooting: true,     // 光圈/快门/ISO/焦距
  datetime: true,     // 日期时间
  gps: true,          // GPS 位置
  description: true,  // 描述/备注
  scanner: true,      // 扫描仪/数字化信息
};

/**
 * 胶片格式对应的画幅宽度 (mm)
 * 用于计算 35mm 等效焦距
 */
const FORMAT_WIDTH_MM = {
  '135': 36,              // 标准 35mm
  '35mm': 36,
  'Half Frame': 24,       // 半格
  'APS': 30.2,            // APS
  '110': 17,              // 110 格式
  '127': 40,              // 127 格式
  '120': 60,              // 中画幅 (按 6x6 计算)
  '220': 60,              // 中画幅 (同 120)
  'Large Format 4x5': 127, // 大画幅 4x5
  '4x5': 127,
  'Large Format 8x10': 254, // 大画幅 8x10
  '8x10': 254,
  'Instant': 79,          // 拍立得
};

// ============================================================================
// 辅助函数
// ============================================================================

/**
 * 解析相机品牌和型号
 * @param {string} cameraString - 相机字符串 (如 "Nikon FM2")
 * @returns {{ make: string, model: string }}
 */
function parseCameraString(cameraString) {
  if (!cameraString) return { make: '', model: '' };
  
  // 常见相机品牌
  const brands = [
    'Nikon', 'Canon', 'Sony', 'Fujifilm', 'Fuji', 'Olympus', 'Pentax',
    'Leica', 'Hasselblad', 'Mamiya', 'Contax', 'Minolta', 'Rollei',
    'Yashica', 'Bronica', 'Phase One', 'Ricoh', 'Sigma', 'Panasonic'
  ];
  
  const str = cameraString.trim();
  
  for (const brand of brands) {
    if (str.toLowerCase().startsWith(brand.toLowerCase())) {
      return {
        make: brand,
        model: str.substring(brand.length).trim() || str
      };
    }
  }
  
  // 无法识别品牌，整体作为型号
  return { make: '', model: str };
}

/**
 * 解析光圈值为 EXIF 格式
 * @param {string|number} aperture - 光圈值 (如 "f/2.8" 或 2.8)
 * @returns {number|null}
 */
function parseAperture(aperture) {
  if (!aperture) return null;
  
  if (typeof aperture === 'number') return aperture;
  
  const str = String(aperture);
  const match = str.match(/f?\/?(\d+\.?\d*)/i);
  if (match) {
    return parseFloat(match[1]);
  }
  
  return null;
}

/**
 * 解析快门速度为 EXIF 格式 (分数)
 * @param {string|number} shutter - 快门速度 (如 "1/125" 或 0.008)
 * @returns {{ numerator: number, denominator: number }|null}
 */
function parseShutterSpeed(shutter) {
  let value = String(shutter ?? '').trim();
  const fraction = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(value);
  if (fraction) {
    const numerator = Number(fraction[1]);
    const denominator = Number(fraction[2]);
    if (!(numerator > 0 && denominator > 0)) return null;
    if (Number.isInteger(numerator) && Number.isInteger(denominator) && numerator <= 0xffffffff && denominator <= 0xffffffff) {
      return { numerator, denominator };
    }
    value = String(numerator / denominator);
  }

  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 0xffffffff) return null;
  const places = (value.split('.')[1] || '').length;
  const scale = Math.min(1e9, Math.floor(0xffffffff / seconds));
  const denominator = /e/i.test(value) ? scale : Math.min(10 ** places, scale);
  const numerator = Math.round(seconds * denominator);
  return numerator > 0 ? { numerator, denominator } : null;
}

/**
 * 解析焦距
 * @param {string|number} focalLength - 焦距 (如 "50mm" 或 50)
 * @returns {number|null}
 */
function parseFocalLength(focalLength) {
  if (!focalLength) return null;
  
  if (typeof focalLength === 'number') return focalLength;
  
  const str = String(focalLength);
  const match = str.match(/(\d+\.?\d*)/);
  if (match) {
    return parseFloat(match[1]);
  }
  
  return null;
}

/**
 * 格式化日期时间为 EXIF 格式
 * @param {string} dateTaken - 日期 (如 "2026-01-15")
 * @param {string} timeTaken - 时间 (如 "14:30:00")
 * @returns {string|null} EXIF 格式 "YYYY:MM:DD HH:MM:SS"
 */
function formatExifDateTime(dateTaken, timeTaken) {
  const { date, time, precision } = resolveCaptureTime({ date_taken: dateTaken, time_taken: timeTaken });
  return precision === 'second' ? `${date.replace(/-/g, ':')} ${time.slice(0, 8)}` : null;
}

/**
 * 将十进制度数转换为 EXIF GPS 格式 (度/分/秒)
 * @param {number} decimal - 十进制度数
 * @returns {[[number, number], [number, number], [number, number]]}
 */
function decimalToDMS(decimal) {
  const abs = Math.abs(decimal);
  const degrees = Math.floor(abs);
  const minutesFloat = (abs - degrees) * 60;
  const minutes = Math.floor(minutesFloat);
  const seconds = Math.round((minutesFloat - minutes) * 60 * 100) / 100;
  
  return [
    [degrees, 1],
    [minutes, 1],
    [Math.round(seconds * 100), 100]
  ];
}

// ============================================================================
// 核心功能
// ============================================================================

/**
 * 从数据库记录构建 EXIF 数据
 * @param {Object} photo - 照片记录 (包含完整的 JOIN 数据)
 * @param {Object} roll - 卷记录 (可选，当 photo 已包含 roll 数据时可为 null)
 * @param {Object} [options] - 选项
 * @returns {Object} EXIF 数据对象
 */
function buildExifData(photo, roll, options = {}) {
  const opts = { ...DEFAULT_EXIF_OPTIONS, ...options };
  const exif = { Software: `${APP_IDENTIFIER} v${APP_VERSION}` };
  const film = isFilmPipelineSource(photo.source_type);

  if (opts.camera) {
    const camera = photo.effective_camera;
    const fromDigitalSource = !film && camera && (photo.camera_metadata_source === 'source_exif' ||
      (photo.camera_metadata_source === 'photo_text' && camera === [photo.source_make, photo.source_model].filter(Boolean).join(' ')));
    const parsed = parseCameraString(camera || '');
    exif.Make = photo.effective_camera_brand || (fromDigitalSource && photo.source_make) || parsed.make || null;
    exif.Model = photo.effective_camera_model || (fromDigitalSource && photo.source_model) || parsed.model || null;
    exif.LensModel = photo.effective_lens || null;
    exif.LensMake = photo.effective_lens_brand || null;
  }

  if (opts.shooting) {
    exif.FNumber = parseAperture(photo.aperture);
    exif.ExposureTime = parseShutterSpeed(photo.shutter_speed);
    exif.ISOSpeedRatings = photo.iso || (film && photo.film_iso) || null;
    exif.FocalLength = parseFocalLength(photo.focal_length);
    if (film && exif.FocalLength) {
      const format = photo.roll_format || roll?.format || photo.film_format;
      const width = FORMAT_WIDTH_MM[format];
      if (width && !['120', '220'].includes(String(format))) {
        exif.FocalLengthIn35mmFormat = Math.round(exif.FocalLength * 36 / width);
      }
    }
    if (Object.hasOwn(photo, 'flash_state')) exif.Flash = photo.flash_state;
    if (!film && photo.white_balance != null) exif.WhiteBalance = photo.white_balance;
    if (!film && /^(sRGB|Adobe RGB|Uncalibrated)$/i.test(photo.color_space || '')) exif.ColorSpace = photo.color_space;
  }

  if (opts.datetime) {
    const { date, time, offset, subseconds, precision } = resolveCaptureTime(photo);
    exif.DateTimeOriginal = precision === 'second' ? formatExifDateTime(date, time) : null;
    exif.OffsetTimeOriginal = exif.DateTimeOriginal ? offset || null : null;
    exif.SubSecTimeOriginal = exif.DateTimeOriginal ? subseconds || null : null;
    exif.CaptureDate = date;
    if (time) {
      const clock = precision === 'minute' ? time.slice(0, 5) : time;
      exif.CaptureDate += 'T' + clock + (subseconds ? '.' + subseconds : '') + (offset || '');
    }
  }

  if (opts.gps) {
    const located = Number.isFinite(photo.latitude) && Number.isFinite(photo.longitude);
    exif.GPSLatitude = located ? decimalToDMS(photo.latitude) : null;
    exif.GPSLatitudeRef = located ? (photo.latitude >= 0 ? 'N' : 'S') : null;
    exif.GPSLongitude = located ? decimalToDMS(photo.longitude) : null;
    exif.GPSLongitudeRef = located ? (photo.longitude >= 0 ? 'E' : 'W') : null;
    exif.GPSAltitude = Number.isFinite(photo.altitude) ? [Math.round(Math.abs(photo.altitude) * 100), 100] : null;
    exif.GPSAltitudeRef = exif.GPSAltitude ? (photo.altitude >= 0 ? 0 : 1) : null;
  }

  if (opts.description) {
    exif.ImageDescription = photo.caption || null;
    exif.UserComment = photo.notes || null;
    exif.Artist = photo.effective_photographer || null;
    if (Object.hasOwn(photo, 'copyright')) exif.Copyright = photo.copyright || null;
  }

  if (film) {
    exif.FilmName = photo.film_name || photo.film_type || null;
    exif.FilmBrand = photo.film_brand || null;
    exif.FilmISO = photo.film_iso || null;
    exif.FilmFormat = photo.film_format || null;
    exif.FilmProcess = photo.film_process || null;
    exif.DevelopLab = photo.develop_lab || null;
    exif.DevelopProcess = photo.develop_process || null;
    exif.DevelopDate = photo.develop_date || null;
    exif.DevelopNote = photo.develop_note || null;
    exif.RollTitle = photo.roll_title || null;
    exif.FrameNumber = photo.frame_number ?? null;
  }

  if (opts.scanner) {
    exif.ScannerMake = film ? photo.source_make || null : null;
    exif.ScannerModel = film ? photo.source_model || null : null;
    exif.ScanSoftware = film ? photo.scan_software || photo.source_software || null : null;
    exif.ScanResolution = film ? photo.scan_resolution ?? null : null;
    exif.ScanBitDepth = film ? photo.scan_bit_depth ?? null : null;
    exif.ScanDate = film ? photo.scan_date || null : null;
    exif.ScannerEquipment = film ? photo.scanner_name || null : null;
    exif.ScannerEquipBrand = film ? photo.scanner_brand || null : null;
    exif.ScannerEquipModel = film ? photo.scanner_model || null : null;
    exif.ScannerType = film ? photo.scanner_type || null : null;
  }
  return exif;
}

/**
 * 写入 EXIF 到 JPEG 图片文件
 * @param {string} filePath - 图片文件路径
 * @param {Object} exifData - EXIF 数据
 * @returns {Promise<void>}
 */
async function writeExif(filePath, exifData) {
  if (!piexif) {
    console.warn('[ExifService] piexifjs not available, skipping EXIF write');
    return;
  }
  
  // 读取原始图片
  const imageData = fs.readFileSync(filePath);
  const base64 = imageData.toString('binary');
  
  // 构建 piexif 格式的 EXIF 对象
  const zeroth = {};
  const exifIfd = {};
  const gpsIfd = {};
  
  // 0th IFD (基本信息)
  if (exifData.Make) zeroth[piexif.ImageIFD.Make] = exifData.Make;
  if (exifData.Model) zeroth[piexif.ImageIFD.Model] = exifData.Model;
  if (exifData.Software) zeroth[piexif.ImageIFD.Software] = exifData.Software;
  if (exifData.Artist) zeroth[piexif.ImageIFD.Artist] = exifData.Artist;
  if (exifData.Copyright) zeroth[piexif.ImageIFD.Copyright] = exifData.Copyright;
  if (exifData.ImageDescription) zeroth[piexif.ImageIFD.ImageDescription] = exifData.ImageDescription;
  
  // Exif IFD (拍摄信息)
  if (exifData.FNumber) {
    exifIfd[piexif.ExifIFD.FNumber] = [Math.round(exifData.FNumber * 10), 10];
  }
  if (exifData.ExposureTime) {
    exifIfd[piexif.ExifIFD.ExposureTime] = [exifData.ExposureTime.numerator, exifData.ExposureTime.denominator];
  }
  if (exifData.ISOSpeedRatings) {
    exifIfd[piexif.ExifIFD.ISOSpeedRatings] = exifData.ISOSpeedRatings;
  }
  if (exifData.FocalLength) {
    exifIfd[piexif.ExifIFD.FocalLength] = [Math.round(exifData.FocalLength * 10), 10];
  }
  if (exifData.DateTimeOriginal) {
    exifIfd[piexif.ExifIFD.DateTimeOriginal] = exifData.DateTimeOriginal;
  }
  if (exifData.DateTimeDigitized) {
    exifIfd[piexif.ExifIFD.DateTimeDigitized] = exifData.DateTimeDigitized;
  }
  if (exifData.LensModel) {
    exifIfd[piexif.ExifIFD.LensModel] = exifData.LensModel;
  }
  if (exifData.UserComment) {
    // UserComment 需要特殊编码
    exifIfd[piexif.ExifIFD.UserComment] = 'ASCII\0\0\0' + exifData.UserComment;
  }
  
  // GPS IFD
  if (exifData.GPSLatitude) {
    gpsIfd[piexif.GPSIFD.GPSLatitude] = exifData.GPSLatitude;
    gpsIfd[piexif.GPSIFD.GPSLatitudeRef] = exifData.GPSLatitudeRef;
  }
  if (exifData.GPSLongitude) {
    gpsIfd[piexif.GPSIFD.GPSLongitude] = exifData.GPSLongitude;
    gpsIfd[piexif.GPSIFD.GPSLongitudeRef] = exifData.GPSLongitudeRef;
  }
  if (exifData.GPSAltitude) {
    gpsIfd[piexif.GPSIFD.GPSAltitude] = exifData.GPSAltitude;
    gpsIfd[piexif.GPSIFD.GPSAltitudeRef] = exifData.GPSAltitudeRef;
  }
  
  // 组合 EXIF 对象
  const exifObj = {
    '0th': zeroth,
    'Exif': exifIfd,
    'GPS': gpsIfd,
    '1st': {},
    'Interop': {},
    'thumbnail': null
  };
  
  // 生成 EXIF 字节
  const exifBytes = piexif.dump(exifObj);
  
  // 插入 EXIF 到图片
  const newImageData = piexif.insert(exifBytes, base64);
  
  // 写入文件
  fs.writeFileSync(filePath, Buffer.from(newImageData, 'binary'));
}

/**
 * 读取图片 EXIF
 * @param {string} filePath - 图片文件路径
 * @returns {Promise<Object>} EXIF 数据
 */
async function readExif(filePath) {
  if (!piexif) {
    console.warn('[ExifService] piexifjs not available, returning empty EXIF');
    return {};
  }
  
  try {
    const imageData = fs.readFileSync(filePath);
    const base64 = imageData.toString('binary');
    const exifObj = piexif.load(base64);
    
    // 转换为简单对象
    const result = {};
    
    // 0th IFD
    for (const [tag, value] of Object.entries(exifObj['0th'] || {})) {
      const tagName = piexif.TAGS['0th'][tag]?.name;
      if (tagName) result[tagName] = value;
    }
    
    // Exif IFD
    for (const [tag, value] of Object.entries(exifObj['Exif'] || {})) {
      const tagName = piexif.TAGS['Exif'][tag]?.name;
      if (tagName) result[tagName] = value;
    }
    
    // GPS IFD
    for (const [tag, value] of Object.entries(exifObj['GPS'] || {})) {
      const tagName = piexif.TAGS['GPS'][tag]?.name;
      if (tagName) result[tagName] = value;
    }
    
    return result;
  } catch (e) {
    console.error('[ExifService] Failed to read EXIF:', e.message);
    return {};
  }
}

/**
 * 使用 exiftool-vendored 写入完整的 EXIF/XMP 数据
 * 支持标准 EXIF、IPTC 和 XMP 自定义命名空间 (FilmGallery)
 * 
 * @param {string} filePath - 图片文件路径
 * @param {Object} exifData - EXIF 数据对象 (由 buildExifData 返回)
 * @param {Object} [options] - 额外选项
 * @param {string[]} [options.keywords] - 关键词/标签
 * @param {string} [options.rollTitle] - 卷标题
 * @returns {Promise<boolean>} 写入是否成功
 */
async function writeExifWithExiftool(filePath, exifData, options = {}) {
  if (!exiftool) {
    console.warn('[ExifService] exiftool-vendored not available, falling back to piexif');
    // 回退到 piexif (不支持 XMP)
    await writeExif(filePath, exifData);
    return true;
  }
  
  const writeData = {};
  const standard = ['Make', 'Model', 'LensMake', 'LensModel', 'FNumber', 'FocalLength', 'FocalLengthIn35mmFormat',
    'DateTimeOriginal', 'OffsetTimeOriginal', 'SubSecTimeOriginal', 'Artist', 'Copyright', 'ImageDescription',
    'UserComment', 'Software', 'WhiteBalance', 'ColorSpace'];
  for (const key of standard) {
    if (Object.hasOwn(exifData, key)) writeData[key] = exifData[key];
  }
  if (Object.hasOwn(exifData, 'ISOSpeedRatings')) writeData.ISO = exifData.ISOSpeedRatings;
  if (Object.hasOwn(exifData, 'Flash')) writeData['EXIF:Flash#'] = exifData.Flash;
  if (Object.hasOwn(exifData, 'ExposureTime')) {
    const shutter = exifData.ExposureTime;
    writeData.ExposureTime = shutter ? `${shutter.numerator}/${shutter.denominator}` : null;
  }
  if (Object.hasOwn(exifData, 'CaptureDate')) writeData['XMP-photoshop:DateCreated'] = exifData.CaptureDate;
  for (const coordinate of ['GPSLatitude', 'GPSLongitude']) {
    if (!Object.hasOwn(exifData, coordinate)) continue;
    const dms = exifData[coordinate];
    const ref = exifData[coordinate + 'Ref'];
    const sign = ref === 'S' || ref === 'W' ? -1 : 1;
    writeData[coordinate] = dms ? sign * (dms[0][0] + dms[1][0] / 60 + dms[2][0] / dms[2][1] / 3600) : null;
    writeData[coordinate + 'Ref'] = ref;
  }
  if (Object.hasOwn(exifData, 'GPSAltitude')) {
    const altitude = exifData.GPSAltitude;
    writeData.GPSAltitude = altitude ? (exifData.GPSAltitudeRef ? -1 : 1) * altitude[0] / altitude[1] : null;
    writeData['EXIF:GPSAltitudeRef#'] = exifData.GPSAltitudeRef;
  }

  if (Object.hasOwn(exifData, 'Artist')) {
    writeData['XMP-dc:Creator'] = exifData.Artist;
    writeData['IPTC:By-line'] = exifData.Artist;
  }
  if (Object.hasOwn(exifData, 'Copyright')) {
    writeData['XMP-dc:Rights'] = exifData.Copyright;
    writeData['IPTC:CopyrightNotice'] = exifData.Copyright;
  }
  if (Object.hasOwn(exifData, 'ImageDescription')) {
    writeData['XMP-dc:Description'] = exifData.ImageDescription;
    writeData['IPTC:Caption-Abstract'] = exifData.ImageDescription;
  }
  if (options.keywords) {
    writeData['XMP-dc:Subject'] = options.keywords.length ? [...new Set(options.keywords)] : null;
    writeData['IPTC:Keywords'] = writeData['XMP-dc:Subject'];
  }

  const custom = ['ScannerMake', 'ScannerModel', 'ScanSoftware', 'ScanResolution', 'ScanBitDepth', 'ScanDate',
    'ScannerEquipment', 'ScannerEquipBrand', 'ScannerEquipModel', 'ScannerType', 'FilmName', 'FilmBrand',
    'FilmISO', 'FilmFormat', 'FilmProcess', 'DevelopLab', 'DevelopProcess', 'DevelopDate', 'DevelopNote', 'RollTitle', 'FrameNumber'];
  for (const key of custom) {
    if (Object.hasOwn(exifData, key)) writeData['XMP-FilmGallery:' + key] = exifData[key];
  }
  await exiftool.write(filePath, writeData, { writeArgs: ['-overwrite_original'], useMWG: false });
  return true;
}

// ============================================================================
// 模块导出
// ============================================================================

module.exports = {
  // 常量
  EXIF_TAG_MAPPING,
  DEFAULT_EXIF_OPTIONS,
  
  // 核心功能
  buildExifData,
  writeExif,
  writeExifWithExiftool,
  readExif,
  
  // 辅助函数
  parseCameraString,
  parseAperture,
  parseShutterSpeed,
  parseFocalLength,
  formatExifDateTime,
  decimalToDMS,
};
