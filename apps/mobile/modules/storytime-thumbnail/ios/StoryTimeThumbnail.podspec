Pod::Spec.new do |spec|
  spec.name = 'StoryTimeThumbnail'
  spec.version = '0.0.0'
  spec.summary = 'Private replay thumbnail transport for StoryTime'
  spec.homepage = 'https://github.com/OmarA1-Bakri/StoryTime'
  spec.license = { :type => 'UNLICENSED' }
  spec.author = 'StoryTime'
  spec.source = { :git => 'https://github.com/OmarA1-Bakri/StoryTime.git' }
  spec.platform = :ios, '15.1'
  spec.swift_version = '5.0'
  spec.static_framework = true
  spec.dependency 'ExpoModulesCore'
  spec.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  spec.source_files = 'StoryTimeThumbnailModule.swift', 'ThumbnailTransport.swift'
end
