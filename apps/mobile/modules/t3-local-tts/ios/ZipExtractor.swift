import Foundation
import zlib

/// Streaming ZIP archive extractor using system libz (supports Stored and Deflate entries).
/// Reads from FileHandle in fixed-size chunks so 100MB+ ONNX weights unpack with < 512 KB RAM.
enum ZipExtractorError: LocalizedError {
  case invalidArchive(String)
  case unsupportedMethod(UInt16)
  case unsafeEntryPath(String)
  case inflateFailed(Int32)

  var errorDescription: String? {
    switch self {
    case .invalidArchive(let detail):
      return "Invalid ZIP archive: \(detail)"
    case .unsupportedMethod(let method):
      return "Unsupported ZIP compression method: \(method)"
    case .unsafeEntryPath(let path):
      return "Unsafe ZIP entry path: \(path)"
    case .inflateFailed(let code):
      return "ZIP inflate failed with zlib code \(code)"
    }
  }
}

private struct ZipCentralEntry {
  let name: String
  let method: UInt16
  let compressedSize: UInt64
  let uncompressedSize: UInt64
  let localHeaderOffset: UInt64
}

enum ZipExtractor {
  private static let eocdSignature: UInt32 = 0x06054b50
  private static let centralSignature: UInt32 = 0x02014b50
  private static let localSignature: UInt32 = 0x04034b50
  private static let ioChunkSize = 65_536

  static func extract(
    zipURL: URL,
    to destinationDir: URL,
    shouldCancel: () -> Bool = { false }
  ) throws {
    let fm = FileManager.default
    try fm.createDirectory(at: destinationDir, withIntermediateDirectories: true)

    let handle = try FileHandle(forReadingFrom: zipURL)
    defer { try? handle.close() }

    let fileSize = try handle.seekToEnd()
    guard fileSize >= 22 else {
      throw ZipExtractorError.invalidArchive("file too small")
    }

    let tailSize = min(fileSize, UInt64(65_557))
    try handle.seek(toOffset: fileSize - tailSize)
    guard let tailData = try handle.read(upToCount: Int(tailSize)), tailData.count >= 22 else {
      throw ZipExtractorError.invalidArchive("cannot read EOCD tail")
    }

    var eocdIndex: Int?
    for idx in stride(from: tailData.count - 22, through: 0, by: -1) {
      if readUInt32(tailData, offset: idx) == eocdSignature {
        eocdIndex = idx
        break
      }
    }
    guard let eocdOffset = eocdIndex else {
      throw ZipExtractorError.invalidArchive("EOCD signature not found")
    }

    let entryCount = Int(readUInt16(tailData, offset: eocdOffset + 10))
    let cdSize = Int(readUInt32(tailData, offset: eocdOffset + 12))
    let cdOffset = UInt64(readUInt32(tailData, offset: eocdOffset + 16))
    guard cdOffset + UInt64(cdSize) <= fileSize else {
      throw ZipExtractorError.invalidArchive("central directory out of bounds")
    }

    try handle.seek(toOffset: cdOffset)
    guard let cdData = try handle.read(upToCount: cdSize), cdData.count == cdSize else {
      throw ZipExtractorError.invalidArchive("cannot read central directory")
    }

    var entries: [ZipCentralEntry] = []
    entries.reserveCapacity(entryCount)
    var cursor = 0
    for _ in 0..<entryCount {
      guard cursor + 46 <= cdData.count else {
        throw ZipExtractorError.invalidArchive("truncated central directory entry")
      }
      guard readUInt32(cdData, offset: cursor) == centralSignature else {
        throw ZipExtractorError.invalidArchive("bad central directory signature")
      }
      let method = readUInt16(cdData, offset: cursor + 10)
      let compSize = UInt64(readUInt32(cdData, offset: cursor + 20))
      let uncompSize = UInt64(readUInt32(cdData, offset: cursor + 24))
      let nameLen = Int(readUInt16(cdData, offset: cursor + 28))
      let extraLen = Int(readUInt16(cdData, offset: cursor + 30))
      let commentLen = Int(readUInt16(cdData, offset: cursor + 32))
      let localOffset = UInt64(readUInt32(cdData, offset: cursor + 42))
      guard cursor + 46 + nameLen + extraLen + commentLen <= cdData.count else {
        throw ZipExtractorError.invalidArchive("entry metadata exceeds central directory")
      }
      let nameSlice = cdData.subdata(in: (cursor + 46)..<(cursor + 46 + nameLen))
      let name = String(data: nameSlice, encoding: .utf8) ?? ""
      entries.append(
        ZipCentralEntry(
          name: name,
          method: method,
          compressedSize: compSize,
          uncompressedSize: uncompSize,
          localHeaderOffset: localOffset
        )
      )
      cursor += 46 + nameLen + extraLen + commentLen
    }

    let canonicalDest = destinationDir.standardizedFileURL.path
    for entry in entries {
      if shouldCancel() {
        throw CancellationError()
      }
      if entry.name.isEmpty || entry.name.hasSuffix("/") {
        continue
      }
      if entry.name.hasPrefix("/") || entry.name.contains("..") {
        throw ZipExtractorError.unsafeEntryPath(entry.name)
      }
      let outURL = destinationDir.appendingPathComponent(entry.name).standardizedFileURL
      guard outURL.path.hasPrefix(canonicalDest + "/") else {
        throw ZipExtractorError.unsafeEntryPath(entry.name)
      }
      try fm.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)

      try handle.seek(toOffset: entry.localHeaderOffset)
      guard let localHeader = try handle.read(upToCount: 30), localHeader.count == 30 else {
        throw ZipExtractorError.invalidArchive("truncated local header for \(entry.name)")
      }
      guard readUInt32(localHeader, offset: 0) == localSignature else {
        throw ZipExtractorError.invalidArchive("bad local header signature for \(entry.name)")
      }
      let localNameLen = Int(readUInt16(localHeader, offset: 26))
      let localExtraLen = Int(readUInt16(localHeader, offset: 28))
      let dataStart = entry.localHeaderOffset + 30 + UInt64(localNameLen + localExtraLen)
      try handle.seek(toOffset: dataStart)

      fm.createFile(atPath: outURL.path, contents: nil)
      let outHandle = try FileHandle(forWritingTo: outURL)
      defer { try? outHandle.close() }

      switch entry.method {
      case 0:
        try copyStored(
          from: handle,
          to: outHandle,
          bytesRemaining: entry.compressedSize,
          shouldCancel: shouldCancel
        )
      case 8:
        try inflateDeflated(
          from: handle,
          to: outHandle,
          compressedSize: entry.compressedSize,
          shouldCancel: shouldCancel
        )
      default:
        throw ZipExtractorError.unsupportedMethod(entry.method)
      }
    }
  }

  private static func copyStored(
    from input: FileHandle,
    to output: FileHandle,
    bytesRemaining: UInt64,
    shouldCancel: () -> Bool
  ) throws {
    var remaining = bytesRemaining
    while remaining > 0 {
      if shouldCancel() { throw CancellationError() }
      let toRead = Int(min(UInt64(ioChunkSize), remaining))
      guard let chunk = try input.read(upToCount: toRead), !chunk.isEmpty else {
        throw ZipExtractorError.invalidArchive("unexpected EOF in stored entry")
      }
      try output.write(contentsOf: chunk)
      remaining -= UInt64(chunk.count)
    }
  }

  private static func inflateDeflated(
    from input: FileHandle,
    to output: FileHandle,
    compressedSize: UInt64,
    shouldCancel: () -> Bool
  ) throws {
    var stream = z_stream()
    let initStatus = inflateInit2_(
      &stream,
      -MAX_WBITS,
      ZLIB_VERSION,
      Int32(MemoryLayout<z_stream>.size)
    )
    guard initStatus == Z_OK else {
      throw ZipExtractorError.inflateFailed(initStatus)
    }
    defer { inflateEnd(&stream) }

    var outBuffer = [UInt8](repeating: 0, count: ioChunkSize)
    var remaining = compressedSize

    while remaining > 0 {
      if shouldCancel() { throw CancellationError() }
      let toRead = Int(min(UInt64(ioChunkSize), remaining))
      guard let inChunk = try input.read(upToCount: toRead), !inChunk.isEmpty else {
        throw ZipExtractorError.invalidArchive("unexpected EOF in deflated entry")
      }
      remaining -= UInt64(inChunk.count)

      var status: Int32 = Z_OK
      try inChunk.withUnsafeBytes { rawIn in
        guard let inBase = rawIn.bindMemory(to: Bytef.self).baseAddress else { return }
        stream.next_in = UnsafeMutablePointer(mutating: inBase)
        stream.avail_in = uInt(inChunk.count)

        while stream.avail_in > 0 {
          let produced: Int = outBuffer.withUnsafeMutableBytes { rawOut in
            guard let outBase = rawOut.bindMemory(to: Bytef.self).baseAddress else { return 0 }
            stream.next_out = outBase
            stream.avail_out = uInt(ioChunkSize)
            status = inflate(&stream, Z_NO_FLUSH)
            return ioChunkSize - Int(stream.avail_out)
          }
          if produced > 0 {
            try output.write(contentsOf: outBuffer.prefix(produced))
          }
          if status == Z_STREAM_END {
            return
          }
          if status != Z_OK && status != Z_BUF_ERROR {
            throw ZipExtractorError.inflateFailed(status)
          }
        }
      }
      if status == Z_STREAM_END {
        break
      }
    }
  }

  private static func readUInt16(_ data: Data, offset: Int) -> UInt16 {
    UInt16(data[offset]) | (UInt16(data[offset + 1]) << 8)
  }

  private static func readUInt32(_ data: Data, offset: Int) -> UInt32 {
    UInt32(data[offset])
      | (UInt32(data[offset + 1]) << 8)
      | (UInt32(data[offset + 2]) << 16)
      | (UInt32(data[offset + 3]) << 24)
  }
}
