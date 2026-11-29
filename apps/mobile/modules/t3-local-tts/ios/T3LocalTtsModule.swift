import AVFoundation
import CryptoKit
import ExpoModulesCore
import Foundation
import SherpaOnnxC

private final class StreamingPlaybackContext {
  let stateLock = NSLock()
  let engine: AVAudioEngine
  let playerNode: AVAudioPlayerNode
  let format: AVAudioFormat
  let playbackGroup = DispatchGroup()
  let startTime: CFAbsoluteTime
  let isCancelled: () -> Bool

  var firstChunkMs: Double = -1
  var totalSamples: Int = 0
  var startedPlayer = false
  var wasCancelled = false

  init(
    engine: AVAudioEngine,
    playerNode: AVAudioPlayerNode,
    format: AVAudioFormat,
    startTime: CFAbsoluteTime,
    isCancelled: @escaping () -> Bool
  ) {
    self.engine = engine
    self.playerNode = playerNode
    self.format = format
    self.startTime = startTime
    self.isCancelled = isCancelled
  }

  func handleChunk(samples: UnsafePointer<Float>?, count: Int32) -> Int32 {
    if isCancelled() {
      stateLock.lock()
      wasCancelled = true
      stateLock.unlock()
      return 0
    }
    guard let samples, count > 0 else {
      return 1
    }
    let frameCount = AVAudioFrameCount(count)
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount),
      let channelData = buffer.floatChannelData?[0]
    else {
      return 1
    }
    buffer.frameLength = frameCount
    channelData.update(from: samples, count: Int(count))

    stateLock.lock()
    if firstChunkMs < 0 {
      firstChunkMs = (CFAbsoluteTimeGetCurrent() - startTime) * 1000.0
    }
    totalSamples += Int(count)
    let shouldStart = !startedPlayer
    startedPlayer = true
    stateLock.unlock()

    playbackGroup.enter()
    playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      self?.playbackGroup.leave()
    }
    if shouldStart && !isCancelled() {
      playerNode.play()
    }
    return isCancelled() ? 0 : 1
  }
}

private func sherpaProgressCallback(
  samples: UnsafePointer<Float>?,
  n: Int32,
  progress: Float,
  arg: UnsafeMutableRawPointer?
) -> Int32 {
  guard let arg else { return 0 }
  let ctx = Unmanaged<StreamingPlaybackContext>.fromOpaque(arg).takeUnretainedValue()
  return ctx.handleChunk(samples: samples, count: n)
}

private final class ModelDownloadDelegate: NSObject, URLSessionDownloadDelegate {
  private let onProgress: (Int64, Int64) -> Void
  private let onComplete: (Result<URL, Error>) -> Void
  private var lastEmitTime: CFAbsoluteTime = 0
  private var completed = false
  private let lock = NSLock()

  init(
    onProgress: @escaping (Int64, Int64) -> Void,
    onComplete: @escaping (Result<URL, Error>) -> Void
  ) {
    self.onProgress = onProgress
    self.onComplete = onComplete
  }

  private func finish(_ result: Result<URL, Error>) {
    lock.lock()
    if completed {
      lock.unlock()
      return
    }
    completed = true
    lock.unlock()
    onComplete(result)
  }

  func urlSession(
    _ session: URLSession,
    downloadTask: URLSessionDownloadTask,
    didWriteData bytesWritten: Int64,
    totalBytesWritten: Int64,
    totalBytesExpectedToWrite: Int64
  ) {
    let now = CFAbsoluteTimeGetCurrent()
    if now - lastEmitTime >= 0.15 || totalBytesWritten == totalBytesExpectedToWrite {
      lastEmitTime = now
      onProgress(totalBytesWritten, totalBytesExpectedToWrite)
    }
  }

  func urlSession(
    _ session: URLSession,
    downloadTask: URLSessionDownloadTask,
    didFinishDownloadingTo location: URL
  ) {
    if let http = downloadTask.response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      finish(
        .failure(
          NSError(
            domain: "T3LocalTts",
            code: http.statusCode,
            userInfo: [NSLocalizedDescriptionKey: "下载模型失败 (HTTP \(http.statusCode))"]
          )
        )
      )
      return
    }
    do {
      let tempCopy = FileManager.default.temporaryDirectory
        .appendingPathComponent("t3-tts-dl-\(UUID().uuidString).zip")
      if FileManager.default.fileExists(atPath: tempCopy.path) {
        try FileManager.default.removeItem(at: tempCopy)
      }
      try FileManager.default.moveItem(at: location, to: tempCopy)
      finish(.success(tempCopy))
    } catch {
      finish(.failure(error))
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let error {
      finish(.failure(error))
    }
  }
}

public final class T3LocalTtsModule: Module {
  private static let requiredKokoroFiles = [
    "model.int8.onnx",
    "voices.bin",
    "tokens.txt",
    "lexicon-us-en.txt",
    "lexicon-zh.txt",
  ]
  private static let optionalRuleFsts = [
    "date-zh.fst",
    "number-zh.fst",
    "phone-zh.fst",
  ]

  private let engineQueue = DispatchQueue(label: "com.t3tools.localtts.engine", qos: .userInitiated)
  private let stateLock = NSLock()

  private var ttsPtr: OpaquePointer?
  private var loadedModelId: String?
  private var loadedSampleRate: Int32 = 24_000
  private var loadedNumSpeakers: Int32 = 0

  private var currentAudioEngine: AVAudioEngine?
  private var currentPlayerNode: AVAudioPlayerNode?
  private var activeGeneration: Int64 = 0
  private var activeDownloadTask: URLSessionDownloadTask?
  private var activeDownloadSession: URLSession?
  private var downloadCancelled = false

  public func definition() -> ModuleDefinition {
    Name("T3LocalTts")

    Events("onDownloadProgress")

    Function("isAvailable") {
      return true
    }

    AsyncFunction("getModelStatus") { (modelId: String) throws -> [String: Any] in
      let dir = try self.modelDirectory(for: modelId)
      let status = self.inspectModelDirectory(dir)
      self.stateLock.lock()
      let isLoaded = self.ttsPtr != nil && self.loadedModelId == modelId
      let sampleRate = Int(self.loadedSampleRate)
      let numSpeakers = Int(self.loadedNumSpeakers)
      self.stateLock.unlock()
      return [
        "modelId": modelId,
        "installed": status.installed,
        "modelDir": dir.path,
        "sizeBytes": Double(status.sizeBytes),
        "filesCount": status.filesCount,
        "loaded": isLoaded,
        "sampleRate": isLoaded ? sampleRate : 24_000,
        "numSpeakers": isLoaded ? numSpeakers : 0,
      ]
    }

    AsyncFunction("downloadAndInstallModel") {
      (modelId: String, urlString: String, expectedSha256: String?) async throws -> [String: Any] in
      guard let url = URL(string: urlString) else {
        throw NSError(
          domain: "T3LocalTts",
          code: 400,
          userInfo: [NSLocalizedDescriptionKey: "无效的模型下载地址"]
        )
      }

      self.stateLock.lock()
      self.downloadCancelled = false
      self.stateLock.unlock()

      self.emitDownloadProgress(
        modelId: modelId,
        phase: "downloading",
        bytesWritten: 0,
        totalBytes: 0,
        progress: 0
      )

      let downloadedZip = try await self.downloadZipFile(modelId: modelId, url: url)
      defer { try? FileManager.default.removeItem(at: downloadedZip) }

      if self.isDownloadCancelled() {
        throw CancellationError()
      }

      self.emitDownloadProgress(
        modelId: modelId,
        phase: "verifying",
        bytesWritten: 0,
        totalBytes: 0,
        progress: 0.92
      )

      let actualSha256 = try self.computeSha256(fileURL: downloadedZip)
      if let expected = expectedSha256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
        !expected.isEmpty,
        actualSha256 != expected
      {
        throw NSError(
          domain: "T3LocalTts",
          code: 422,
          userInfo: [
            NSLocalizedDescriptionKey:
              "模型文件校验失败（SHA-256 不匹配，请重试下载）"
          ]
        )
      }

      self.emitDownloadProgress(
        modelId: modelId,
        phase: "extracting",
        bytesWritten: 0,
        totalBytes: 0,
        progress: 0.95
      )

      let finalDir = try self.modelDirectory(for: modelId)
      let stagingDir = finalDir.deletingLastPathComponent()
        .appendingPathComponent("\(modelId).staging-\(UUID().uuidString)", isDirectory: true)
      defer { try? FileManager.default.removeItem(at: stagingDir) }

      try ZipExtractor.extract(
        zipURL: downloadedZip,
        to: stagingDir,
        shouldCancel: { [weak self] in self?.isDownloadCancelled() ?? true }
      )

      let stagingStatus = self.inspectModelDirectory(stagingDir)
      guard stagingStatus.installed else {
        throw NSError(
          domain: "T3LocalTts",
          code: 500,
          userInfo: [NSLocalizedDescriptionKey: "解压后的模型文件不完整"]
        )
      }

      // Unload if replacing the currently active model
      self.stateLock.lock()
      let shouldUnload = self.loadedModelId == modelId
      self.stateLock.unlock()
      if shouldUnload {
        await self.unloadEngine()
      }

      let fm = FileManager.default
      try fm.createDirectory(at: finalDir.deletingLastPathComponent(), withIntermediateDirectories: true)
      if fm.fileExists(atPath: finalDir.path) {
        try fm.removeItem(at: finalDir)
      }
      try fm.moveItem(at: stagingDir, to: finalDir)
      self.excludeFromBackup(finalDir)

      let installedStatus = self.inspectModelDirectory(finalDir)
      self.emitDownloadProgress(
        modelId: modelId,
        phase: "ready",
        bytesWritten: installedStatus.sizeBytes,
        totalBytes: installedStatus.sizeBytes,
        progress: 1.0
      )

      return [
        "modelId": modelId,
        "installed": installedStatus.installed,
        "modelDir": finalDir.path,
        "sizeBytes": Double(installedStatus.sizeBytes),
        "sha256": actualSha256,
      ]
    }

    AsyncFunction("cancelDownload") { () -> Void in
      self.stateLock.lock()
      self.downloadCancelled = true
      let task = self.activeDownloadTask
      self.activeDownloadTask = nil
      self.stateLock.unlock()
      task?.cancel()
    }

    AsyncFunction("deleteModel") { (modelId: String) async throws -> Void in
      self.stateLock.lock()
      let shouldUnload = self.loadedModelId == modelId
      self.stateLock.unlock()
      if shouldUnload {
        self.stopPlaybackInternal()
        await self.unloadEngine()
      }
      let dir = try self.modelDirectory(for: modelId)
      if FileManager.default.fileExists(atPath: dir.path) {
        try FileManager.default.removeItem(at: dir)
      }
    }

    AsyncFunction("loadModel") { (modelId: String, numThreads: Int?) async throws -> [String: Any] in
      let dir = try self.modelDirectory(for: modelId)
      let status = self.inspectModelDirectory(dir)
      guard status.installed else {
        throw NSError(
          domain: "T3LocalTts",
          code: 404,
          userInfo: [NSLocalizedDescriptionKey: "本机语音模型尚未下载，请先下载模型"]
        )
      }
      return try await self.loadEngine(modelId: modelId, modelDir: dir, requestedThreads: numThreads)
    }

    AsyncFunction("unloadModel") { () async -> Void in
      self.stopPlaybackInternal()
      await self.unloadEngine()
    }

    AsyncFunction("speakStream") {
      (modelId: String, text: String, speakerId: Int, speed: Double) async throws -> [String: Any] in
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        return [
          "durationMs": 0,
          "firstChunkMs": 0,
          "sampleRate": 24_000,
          "cancelled": false,
          "rtf": 0,
        ]
      }

      self.stateLock.lock()
      let needsLoad = self.ttsPtr == nil || self.loadedModelId != modelId
      self.stateLock.unlock()
      if needsLoad {
        let dir = try self.modelDirectory(for: modelId)
        _ = try await self.loadEngine(modelId: modelId, modelDir: dir, requestedThreads: nil)
      }

      self.stopPlaybackInternal()
      self.stateLock.lock()
      self.activeGeneration += 1
      let myGen = self.activeGeneration
      self.stateLock.unlock()

      return try await withCheckedThrowingContinuation { continuation in
        self.engineQueue.async {
          let result = self.runStreamingSynthesis(
            text: trimmed,
            speakerId: Int32(speakerId),
            speed: Float(speed),
            generation: myGen
          )
          switch result {
          case .success(let payload):
            continuation.resume(returning: payload)
          case .failure(let err):
            continuation.resume(throwing: err)
          }
        }
      }
    }

    AsyncFunction("stop") { () -> Void in
      self.stopPlaybackInternal()
    }

    AsyncFunction("synthesizeToWav") {
      (modelId: String, text: String, speakerId: Int, speed: Double, outputPath: String) async throws -> [String: Any] in
      self.stateLock.lock()
      let needsLoad = self.ttsPtr == nil || self.loadedModelId != modelId
      self.stateLock.unlock()
      if needsLoad {
        let dir = try self.modelDirectory(for: modelId)
        _ = try await self.loadEngine(modelId: modelId, modelDir: dir, requestedThreads: nil)
      }

      return try await withCheckedThrowingContinuation { continuation in
        self.engineQueue.async {
          self.stateLock.lock()
          let ptr = self.ttsPtr
          self.stateLock.unlock()
          guard let ptr else {
            continuation.resume(
              throwing: NSError(
                domain: "T3LocalTts",
                code: 500,
                userInfo: [NSLocalizedDescriptionKey: "本机语音引擎未加载"]
              )
            )
            return
          }
          let t0 = CFAbsoluteTimeGetCurrent()
          var genCfg = SherpaOnnxGenerationConfig()
          genCfg.silence_scale = 0.2
          genCfg.speed = Float(speed)
          genCfg.sid = Int32(speakerId)
          let audioPtr: UnsafePointer<SherpaOnnxGeneratedAudio>? = text.withCString { cText in
            SherpaOnnxOfflineTtsGenerateWithConfig(ptr, cText, &genCfg, nil, nil)
          }
          let elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
          guard let audioPtr else {
            continuation.resume(
              throwing: NSError(
                domain: "T3LocalTts",
                code: 500,
                userInfo: [NSLocalizedDescriptionKey: "离线语音合成返回空结果"]
              )
            )
            return
          }
          defer { SherpaOnnxDestroyOfflineTtsGeneratedAudio(audioPtr) }
          let sr = Int(audioPtr.pointee.sample_rate)
          let n = Int(audioPtr.pointee.n)
          let writeOk = outputPath.withCString { cOut in
            SherpaOnnxWriteWave(audioPtr.pointee.samples, audioPtr.pointee.n, audioPtr.pointee.sample_rate, cOut)
          }
          guard writeOk == 1 else {
            continuation.resume(
              throwing: NSError(
                domain: "T3LocalTts",
                code: 500,
                userInfo: [NSLocalizedDescriptionKey: "写入本地 WAV 文件失败"]
              )
            )
            return
          }
          let audioSec = sr > 0 ? Double(n) / Double(sr) : 0
          let rtf = audioSec > 0 ? (elapsedMs / 1000.0) / audioSec : 0
          continuation.resume(returning: [
            "sampleRate": sr,
            "numSamples": n,
            "elapsedMs": elapsedMs,
            "audioMs": audioSec * 1000.0,
            "rtf": rtf,
            "outputPath": outputPath,
          ])
        }
      }
    }

    OnDestroy {
      self.stopPlaybackInternal()
      self.engineQueue.sync {
        self.destroyEngineLocked()
      }
    }
  }

  private func isDownloadCancelled() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return downloadCancelled
  }

  private func isGenerationCancelled(_ generation: Int64) -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return activeGeneration != generation
  }

  private func emitDownloadProgress(
    modelId: String,
    phase: String,
    bytesWritten: Int64,
    totalBytes: Int64,
    progress: Double
  ) {
    sendEvent(
      "onDownloadProgress",
      [
        "modelId": modelId,
        "phase": phase,
        "bytesWritten": Double(bytesWritten),
        "totalBytes": Double(totalBytes),
        "progress": progress,
      ]
    )
  }

  private func modelDirectory(for modelId: String) throws -> URL {
    let clean = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty, !clean.contains("/"), !clean.contains("..") else {
      throw NSError(
        domain: "T3LocalTts",
        code: 400,
        userInfo: [NSLocalizedDescriptionKey: "无效的模型标识: \(modelId)"]
      )
    }
    let appSupport = try FileManager.default.url(
      for: .applicationSupportDirectory,
      in: .userDomainMask,
      appropriateFor: nil,
      create: true
    )
    let root = appSupport.appendingPathComponent("t3-local-tts", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    excludeFromBackup(root)
    return root.appendingPathComponent(clean, isDirectory: true)
  }

  private func excludeFromBackup(_ url: URL) {
    var mutable = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutable.setResourceValues(values)
  }

  private func inspectModelDirectory(_ dir: URL) -> (installed: Bool, sizeBytes: Int64, filesCount: Int) {
    let fm = FileManager.default
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue else {
      return (false, 0, 0)
    }
    for req in Self.requiredKokoroFiles {
      let f = dir.appendingPathComponent(req)
      guard fm.fileExists(atPath: f.path) else {
        return (false, 0, 0)
      }
    }
    var totalSize: Int64 = 0
    var count = 0
    if let items = try? fm.contentsOfDirectory(
      at: dir,
      includingPropertiesForKeys: [.fileSizeKey],
      options: [.skipsHiddenFiles]
    ) {
      for item in items {
        if let size = try? item.resourceValues(forKeys: [.fileSizeKey]).fileSize {
          totalSize += Int64(size)
          count += 1
        }
      }
    }
    return (true, totalSize, count)
  }

  private func downloadZipFile(modelId: String, url: URL) async throws -> URL {
    try await withCheckedThrowingContinuation { continuation in
      let delegate = ModelDownloadDelegate(
        onProgress: { [weak self] written, total in
          let frac = total > 0 ? min(0.90, (Double(written) / Double(total)) * 0.90) : 0
          self?.emitDownloadProgress(
            modelId: modelId,
            phase: "downloading",
            bytesWritten: written,
            totalBytes: total,
            progress: frac
          )
        },
        onComplete: { [weak self] result in
          self?.stateLock.lock()
          self?.activeDownloadTask = nil
          let session = self?.activeDownloadSession
          self?.activeDownloadSession = nil
          self?.stateLock.unlock()
          session?.finishTasksAndInvalidate()
          continuation.resume(with: result)
        }
      )
      let config = URLSessionConfiguration.default
      config.waitsForConnectivity = true
      config.timeoutIntervalForRequest = 30
      config.timeoutIntervalForResource = 600
      let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
      let task = session.downloadTask(with: url)
      self.stateLock.lock()
      self.activeDownloadSession = session
      self.activeDownloadTask = task
      self.stateLock.unlock()
      task.resume()
    }
  }

  private func computeSha256(fileURL: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: fileURL)
    defer { try? handle.close() }
    var hasher = SHA256()
    while true {
      if isDownloadCancelled() { throw CancellationError() }
      let chunk = try handle.read(upToCount: 262_144)
      guard let chunk, !chunk.isEmpty else { break }
      hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private func loadEngine(
    modelId: String,
    modelDir: URL,
    requestedThreads: Int?
  ) async throws -> [String: Any] {
    try await withCheckedThrowingContinuation { continuation in
      self.engineQueue.async {
        self.stateLock.lock()
        if self.ttsPtr != nil && self.loadedModelId == modelId {
          let sr = Int(self.loadedSampleRate)
          let spk = Int(self.loadedNumSpeakers)
          self.stateLock.unlock()
          continuation.resume(returning: [
            "modelId": modelId,
            "sampleRate": sr,
            "numSpeakers": spk,
          ])
          return
        }
        self.stateLock.unlock()

        self.destroyEngineLocked()

        let modelPath = modelDir.appendingPathComponent("model.int8.onnx").path
        let voicesPath = modelDir.appendingPathComponent("voices.bin").path
        let tokensPath = modelDir.appendingPathComponent("tokens.txt").path
        let lexiconPath = [
          modelDir.appendingPathComponent("lexicon-us-en.txt").path,
          modelDir.appendingPathComponent("lexicon-zh.txt").path,
        ].joined(separator: ",")
        let ruleFsts = Self.optionalRuleFsts
          .map { modelDir.appendingPathComponent($0).path }
          .filter { FileManager.default.fileExists(atPath: $0) }
          .joined(separator: ",")
        let threads = Int32(
          max(1, min(requestedThreads ?? max(2, ProcessInfo.processInfo.activeProcessorCount / 2), 4))
        )

        let created: OpaquePointer? = modelPath.withCString { cModel in
          voicesPath.withCString { cVoices in
            tokensPath.withCString { cTokens in
              lexiconPath.withCString { cLexicon in
                ruleFsts.withCString { cFsts in
                  "cpu".withCString { cProvider in
                    "".withCString { cEmpty in
                      var kokoro = SherpaOnnxOfflineTtsKokoroModelConfig()
                      kokoro.model = cModel
                      kokoro.voices = cVoices
                      kokoro.tokens = cTokens
                      kokoro.data_dir = cEmpty
                      kokoro.length_scale = 1.0
                      kokoro.dict_dir = cEmpty
                      kokoro.lexicon = cLexicon
                      kokoro.lang = cEmpty

                      var modelCfg = SherpaOnnxOfflineTtsModelConfig()
                      modelCfg.kokoro = kokoro
                      modelCfg.num_threads = threads
                      modelCfg.debug = 0
                      modelCfg.provider = cProvider

                      var cfg = SherpaOnnxOfflineTtsConfig()
                      cfg.model = modelCfg
                      cfg.rule_fsts = cFsts
                      cfg.rule_fars = cEmpty
                      cfg.max_num_sentences = 1
                      cfg.silence_scale = 0.2

                      return SherpaOnnxCreateOfflineTts(&cfg)
                    }
                  }
                }
              }
            }
          }
        }

        guard let created else {
          continuation.resume(
            throwing: NSError(
              domain: "T3LocalTts",
              code: 500,
              userInfo: [NSLocalizedDescriptionKey: "初始化 Sherpa-ONNX 离线语音引擎失败"]
            )
          )
          return
        }

        let sr = SherpaOnnxOfflineTtsSampleRate(created)
        let spk = SherpaOnnxOfflineTtsNumSpeakers(created)
        self.stateLock.lock()
        self.ttsPtr = created
        self.loadedModelId = modelId
        self.loadedSampleRate = sr > 0 ? sr : 24_000
        self.loadedNumSpeakers = spk
        self.stateLock.unlock()

        continuation.resume(returning: [
          "modelId": modelId,
          "sampleRate": Int(sr > 0 ? sr : 24_000),
          "numSpeakers": Int(spk),
        ])
      }
    }
  }

  private func unloadEngine() async {
    await withCheckedContinuation { continuation in
      self.engineQueue.async {
        self.destroyEngineLocked()
        continuation.resume()
      }
    }
  }

  private func destroyEngineLocked() {
    stateLock.lock()
    let ptr = ttsPtr
    ttsPtr = nil
    loadedModelId = nil
    loadedNumSpeakers = 0
    stateLock.unlock()
    if let ptr {
      SherpaOnnxDestroyOfflineTts(ptr)
    }
  }

  private func stopPlaybackInternal() {
    stateLock.lock()
    activeGeneration += 1
    let player = currentPlayerNode
    let engine = currentAudioEngine
    currentPlayerNode = nil
    currentAudioEngine = nil
    stateLock.unlock()

    player?.stop()
    engine?.stop()
    engine?.reset()
  }

  private func runStreamingSynthesis(
    text: String,
    speakerId: Int32,
    speed: Float,
    generation: Int64
  ) -> Result<[String: Any], Error> {
    stateLock.lock()
    let ptr = ttsPtr
    let sampleRate = Double(loadedSampleRate > 0 ? loadedSampleRate : 24_000)
    stateLock.unlock()

    guard let ptr else {
      return .failure(
        NSError(
          domain: "T3LocalTts",
          code: 500,
          userInfo: [NSLocalizedDescriptionKey: "本机语音模型尚未加载"]
        )
      )
    }

    if isGenerationCancelled(generation) {
      return .success([
        "durationMs": 0,
        "firstChunkMs": 0,
        "sampleRate": Int(sampleRate),
        "cancelled": true,
        "rtf": 0,
      ])
    }

    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
      try session.setActive(true)
    } catch {
      return .failure(error)
    }

    let engine = AVAudioEngine()
    let playerNode = AVAudioPlayerNode()
    guard let format = AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: sampleRate,
      channels: 1,
      interleaved: false
    ) else {
      return .failure(
        NSError(
          domain: "T3LocalTts",
          code: 500,
          userInfo: [NSLocalizedDescriptionKey: "无法创建本地音频输出格式"]
        )
      )
    }

    engine.attach(playerNode)
    engine.connect(playerNode, to: engine.mainMixerNode, format: format)

    do {
      try engine.start()
    } catch {
      return .failure(error)
    }

    stateLock.lock()
    currentAudioEngine = engine
    currentPlayerNode = playerNode
    stateLock.unlock()

    let startTime = CFAbsoluteTimeGetCurrent()
    let playbackCtx = StreamingPlaybackContext(
      engine: engine,
      playerNode: playerNode,
      format: format,
      startTime: startTime,
      isCancelled: { [weak self] in self?.isGenerationCancelled(generation) ?? true }
    )

    var genCfg = SherpaOnnxGenerationConfig()
    genCfg.silence_scale = 0.2
    genCfg.speed = max(0.5, min(2.0, speed))
    genCfg.sid = max(0, speakerId)

    let opaqueCtx = Unmanaged.passUnretained(playbackCtx).toOpaque()
    let audioPtr: UnsafePointer<SherpaOnnxGeneratedAudio>? = text.withCString { cText in
      SherpaOnnxOfflineTtsGenerateWithConfig(ptr, cText, &genCfg, sherpaProgressCallback, opaqueCtx)
    }
    let synthElapsedSec = CFAbsoluteTimeGetCurrent() - startTime
    if let audioPtr {
      SherpaOnnxDestroyOfflineTtsGeneratedAudio(audioPtr)
    }

    // Wait for queued audio buffers to finish playing unless cancelled.
    while !isGenerationCancelled(generation) {
      let waitResult = playbackCtx.playbackGroup.wait(timeout: .now() + .milliseconds(40))
      if waitResult == .success {
        break
      }
    }

    stateLock.lock()
    if currentPlayerNode === playerNode {
      currentPlayerNode = nil
    }
    if currentAudioEngine === engine {
      currentAudioEngine = nil
    }
    stateLock.unlock()

    playerNode.stop()
    engine.stop()

    playbackCtx.stateLock.lock()
    let firstMs = max(0.0, playbackCtx.firstChunkMs)
    let totalSamples = playbackCtx.totalSamples
    let cancelled = playbackCtx.wasCancelled || isGenerationCancelled(generation)
    playbackCtx.stateLock.unlock()

    let audioSec = sampleRate > 0 ? Double(totalSamples) / sampleRate : 0
    let rtf = audioSec > 0 ? synthElapsedSec / audioSec : 0
    return .success([
      "durationMs": audioSec * 1000.0,
      "firstChunkMs": firstMs,
      "sampleRate": Int(sampleRate),
      "cancelled": cancelled,
      "rtf": rtf,
    ])
  }
}
