Pod::Spec.new do |s|
  s.name = 'T3LocalTts'
  s.version = '1.0.0'
  s.summary = 'On-device Sherpa-ONNX offline neural TTS with real-time PCM streaming for Hapi Code.'
  s.author = 'Hapi Code'
  s.homepage = 'https://t3.bobmcmxciv.xin'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.vendored_frameworks = 'Vendor/sherpa-onnx.xcframework', 'Vendor/onnxruntime.xcframework'
  s.frameworks = 'AVFoundation', 'Accelerate', 'CoreML', 'Foundation'
  s.libraries = 'c++', 'z'
  s.swift_version = '5.9'
end
